"""标准库 HTTP 服务：对浏览器提供 JSON API 并托管静态管理台（同源，无跨域问题）。"""
from __future__ import annotations

import json
import mimetypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

from . import classifier, commission, config, database, exports, finance_api, sync


def _db_counts(conn) -> dict:
    tables = ["orders", "order_lines", "staff", "customers", "commission_run", "commission_result"]
    out = {}
    for t in tables:
        out[t] = conn.execute(f"SELECT COUNT(*) c FROM {t}").fetchone()["c"]
    out["watermarks"] = {r["object"]: r["watermark"]
                         for r in conn.execute("SELECT object,watermark FROM sync_state").fetchall()}
    out["recent_logs"] = [dict(r) for r in conn.execute(
        "SELECT object,finished_at,pulled,status,message FROM sync_log ORDER BY id DESC LIMIT 10").fetchall()]
    return out


class Handler(BaseHTTPRequestHandler):
    server_version = "CRMCommission/1.0"

    def log_message(self, *args):  # 静默默认访问日志
        pass

    # ---------- 响应工具 ----------
    def _json(self, payload, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _download(self, body: bytes, filename: str) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(filename)}")
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> dict:
        length = int(self.headers.get("Content-Length", 0))
        if not length:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def _static(self, rel: str) -> None:
        rel = rel or "index.html"
        target = (config.WEB_DIR / rel).resolve()
        if not str(target).startswith(str(config.WEB_DIR.resolve())) or not target.is_file():
            self._json({"error": "not found"}, 404)
            return
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---------- 路由 ----------
    def do_GET(self) -> None:
        try:
            parsed = urlparse(self.path)
            path, qs = parsed.path, parse_qs(parsed.query)
            if path.startswith("/api/"):
                self._route_get(path, qs)
            else:
                self._static(path.lstrip("/"))
        except (ValueError, KeyError, json.JSONDecodeError) as exc:
            self._json({"error": str(exc)}, 400)
        except Exception as exc:  # noqa: BLE001
            self._json({"error": str(exc)}, 500)

    def do_POST(self) -> None:
        try:
            path = urlparse(self.path).path
            body = self._read_body()
            if path.startswith("/api/finance/"):
                result = finance_api.post(path, body)
                self._json(result if result is not None else {"error": "not found"}, 200 if result is not None else 404)
            elif path == "/api/sync":
                sync.start_sync_background(body.get("objects"))
                self._json({"ok": True, "status": sync.get_status()})
            elif path == "/api/commission/run":
                self._json(commission.run_calculation(body.get("note", "")))
            else:
                self._json({"error": "not found"}, 404)
        except (ValueError, KeyError, json.JSONDecodeError) as exc:
            self._json({"error": str(exc)}, 400)
        except Exception as exc:  # noqa: BLE001
            self._json({"error": str(exc)}, 500)

    def do_PUT(self) -> None:
        try:
            path = urlparse(self.path).path
            if path == "/api/sku-rules":
                self._update_rule(self._read_body())
            else:
                self._json({"error": "not found"}, 404)
        except (ValueError, KeyError, json.JSONDecodeError) as exc:
            self._json({"error": str(exc)}, 400)
        except Exception as exc:  # noqa: BLE001
            self._json({"error": str(exc)}, 500)

    # ---------- GET 业务 ----------
    def _route_get(self, path: str, qs: dict) -> None:
        conn = database.connect()
        try:
            if path == "/api/finance/settlements/export":
                q = {k: v[-1] for k, v in qs.items()}
                body, filename = exports.settlement_export(q.get("period"), self._int(qs, "batch_id"))
                self._download(body, filename)
            elif path.startswith("/api/finance/"):
                q = {k: v[-1] for k, v in qs.items()}
                result = finance_api.get(path, q)
                self._json(result if result is not None else {"error": "not found"}, 200 if result is not None else 404)
            elif path == "/api/health":
                self._json({"ok": True, "has_credentials": config.has_credentials(),
                            "currency": config.COMMISSION_CURRENCY, "namespace": config.NAMESPACE})
            elif path == "/api/sync/status":
                self._json(sync.get_status())
            elif path == "/api/db/stats":
                self._json(_db_counts(conn))
            elif path == "/api/orders":
                self._orders(conn, qs)
            elif path.startswith("/api/orders/"):
                self._order_detail(conn, path.rsplit("/", 1)[-1])
            elif path == "/api/lines":
                self._lines(conn, qs)
            elif path == "/api/staff":
                self._json({"items": [dict(r) for r in conn.execute(
                    "SELECT * FROM staff ORDER BY name").fetchall()]})
            elif path == "/api/customers":
                self._json({"items": [dict(r) for r in conn.execute(
                    "SELECT * FROM customers ORDER BY name LIMIT 500").fetchall()]})
            elif path == "/api/sku-rules":
                self._json({"items": [dict(r) for r in conn.execute(
                    "SELECT * FROM sku_rule ORDER BY match_type,sku_key").fetchall()]})
            elif path == "/api/commission/runs":
                self._json({"items": commission.list_runs()})
            elif path == "/api/commission/results":
                self._json(commission.list_results(
                    run_id=self._int(qs, "run_id"), status=self._str(qs, "status"),
                    staff_id=self._str(qs, "staff_id"), only_unknown="unknown" in qs,
                    category=self._str(qs, "category"), sku=self._str(qs, "sku"),
                    is_first=self._int(qs, "is_first"),
                    limit=self._int(qs, "limit") or 300, offset=self._int(qs, "offset") or 0))
            elif path == "/api/commission/summary":
                self._json(commission.summary(self._int(qs, "run_id")))
            else:
                self._json({"error": "not found"}, 404)
        finally:
            conn.close()

    def _orders(self, conn, qs: dict) -> None:
        if "facets" in qs:  # 筛选项枚举：付款/发货状态、国家、签约主体去重值
            self._json({
                "financial": [r["v"] for r in conn.execute(
                    "SELECT DISTINCT financial_status v FROM orders WHERE financial_status IS NOT NULL AND financial_status!='' ORDER BY v")],
                "fulfillment": [r["v"] for r in conn.execute(
                    "SELECT DISTINCT fulfillment_status v FROM orders WHERE fulfillment_status IS NOT NULL AND fulfillment_status!='' ORDER BY v")],
                "countries": [r["v"] for r in conn.execute(
                    "SELECT DISTINCT country v FROM orders WHERE country IS NOT NULL AND country!='' ORDER BY v")],
                "entities": [r["v"] for r in conn.execute(
                    "SELECT DISTINCT entity v FROM orders WHERE entity IS NOT NULL AND entity!='' ORDER BY v")],
            })
            return
        limit = self._int(qs, "limit") or 50
        offset = self._int(qs, "offset") or 0
        where, params = [], []
        search = self._str(qs, "search")
        if search:  # 支持订单号/CRM ID/Shopify ID/客户名/邮箱
            where.append("(o.name LIKE ? OR o.order_id LIKE ? OR o.shopify_id LIKE ? "
                         "OR c.name LIKE ? OR o.email LIKE ?)")
            like = f"%{search}%"
            params += [like, like, like, like, like]
        if self._str(qs, "financial_status"):
            where.append("o.financial_status=?"); params.append(self._str(qs, "financial_status"))
        if self._str(qs, "fulfillment_status"):
            where.append("o.fulfillment_status=?"); params.append(self._str(qs, "fulfillment_status"))
        if self._str(qs, "country"):
            where.append("o.country=?"); params.append(self._str(qs, "country"))
        if self._str(qs, "entity"):
            where.append("o.entity=?"); params.append(self._str(qs, "entity"))
        ts_expr = "COALESCE(o.created_at,o.updated_at)"
        for key, op in (("date_from", ">="), ("date_to", "<")):
            raw = self._str(qs, key)
            if raw:
                from datetime import datetime, timedelta
                dt = datetime.strptime(raw, "%Y-%m-%d")
                if key == "date_to":
                    dt += timedelta(days=1)  # 截止日期取次日开区间，包含当天
                where.append(f"{ts_expr} {op} ?")
                params.append(int(dt.timestamp() * 1000))
        clause = ("WHERE " + " AND ".join(where)) if where else ""
        join = "FROM orders o LEFT JOIN customers c ON c.customer_id=o.customer_id"
        total = conn.execute(f"SELECT COUNT(*) c {join} {clause}", params).fetchone()["c"]
        rows = conn.execute(
            f"SELECT o.*, c.name AS customer_name {join} {clause} "
            f"ORDER BY {ts_expr} DESC LIMIT ? OFFSET ?",
            params + [limit, offset]).fetchall()
        self._json({"total": total, "items": [dict(r) for r in rows]})

    def _order_detail(self, conn, order_id: str) -> None:
        order = conn.execute(
            "SELECT o.*, c.name AS customer_name FROM orders o "
            "LEFT JOIN customers c ON c.customer_id=o.customer_id WHERE o.order_id=?",
            (order_id,)).fetchone()
        if not order:
            self._json({"error": "order not found"}, 404); return
        lines = conn.execute("SELECT * FROM order_lines WHERE order_id=? ORDER BY line_id",
                             (order_id,)).fetchall()
        self._json({"order": dict(order), "lines": [dict(r) for r in lines]})

    def _lines(self, conn, qs: dict) -> None:
        limit = self._int(qs, "limit") or 100
        offset = self._int(qs, "offset") or 0
        role = self._str(qs, "role")
        where, params = [], []
        if self._str(qs, "order_id"):
            where.append("l.order_id=?"); params.append(self._str(qs, "order_id"))
        if self._str(qs, "staff_id"):
            where.append("l.consultant_id=?"); params.append(self._str(qs, "staff_id"))
        sku = self._str(qs, "sku")
        if sku:
            where.append("l.sku LIKE ?"); params.append(f"%{sku}%")
        clause = ("WHERE " + " AND ".join(where)) if where else ""
        exact, prefixes = classifier.load_rules(conn)
        # 角色是判型结果而非存储字段：带 role 筛选时先判型再过滤、最后分页
        sql = f"""SELECT l.*, s.name AS staff_name FROM order_lines l
                  LEFT JOIN staff s ON s.staff_id=l.consultant_id
                  {clause} ORDER BY l.order_id,l.line_id"""
        if not role:
            total = conn.execute(f"SELECT COUNT(*) c FROM order_lines l {clause}", params).fetchone()["c"]
            rows = conn.execute(sql + " LIMIT ? OFFSET ?", params + [limit, offset]).fetchall()
        else:
            rows = conn.execute(sql, params).fetchall()
        items = []
        for r in rows:
            d = dict(r)
            d.update({k: classifier.classify_sku(d.get("sku"), exact, prefixes)[k]
                      for k in ("category", "commissionable", "kit_role", "matched")})
            if role and d["kit_role"] != role:
                continue
            items.append(d)
        if role:
            total = len(items)
            items = items[offset:offset + limit]
        self._json({"total": total, "items": items})

    def _update_rule(self, body: dict) -> None:
        key = body.get("sku_key")
        if not key:
            self._json({"error": "sku_key required"}, 400); return
        conn = database.connect()
        with database._LOCK:
            exists = conn.execute("SELECT 1 FROM sku_rule WHERE sku_key=?", (key,)).fetchone()
            if not exists:
                conn.close(); self._json({"error": "rule not found"}, 404); return
            conn.execute(
                "UPDATE sku_rule SET category=?,commissionable=?,kit_role=?,note=? WHERE sku_key=?",
                (body.get("category"), 1 if body.get("commissionable") else 0,
                 body.get("kit_role"), body.get("note"), key))
            conn.commit()
        conn.close()
        self._json({"ok": True})

    @staticmethod
    def _int(qs: dict, key: str) -> int | None:
        try:
            return int(qs.get(key, [None])[0])
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _str(qs: dict, key: str) -> str | None:
        v = qs.get(key, [None])[0]
        return v if v not in (None, "") else None


def serve() -> None:
    database.init_db()
    # 指定端口被占用时自动向后寻找可用端口，避免与本机其他服务冲突
    httpd = None
    port = config.HTTP_PORT
    last_err = None
    for candidate in range(config.HTTP_PORT, config.HTTP_PORT + 20):
        try:
            httpd = ThreadingHTTPServer((config.HTTP_HOST, candidate), Handler)
            port = candidate
            break
        except OSError as exc:
            last_err = exc
    if httpd is None:
        raise SystemExit(f"端口 {config.HTTP_PORT}~{config.HTTP_PORT + 19} 均被占用：{last_err}")
    print(f"CRM 佣金系统已启动：http://{config.HTTP_HOST}:{port}")
    print(f"数据库：{config.DB_PATH}    佣金币种：{config.COMMISSION_CURRENCY}")
    if not config.has_credentials():
        print("警告：尚未配置 CRM_CLIENT_ID / CRM_CLIENT_SECRET，同步功能不可用（可先看空系统界面）。")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
