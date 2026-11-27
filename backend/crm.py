"""飞书 aPaaS OpenAPI 客户端：鉴权、records_query、元数据、限流退避、全量迭代。

仅使用 Python 标准库。所有调用细节与《CRM_OpenAPI对接详细说明.md》一致。
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Any, Iterator

from . import config


class CRMError(RuntimeError):
    def __init__(self, code: str, msg: str):
        super().__init__(f"[{code}] {msg}")
        self.code = code
        self.msg = msg


class CRMClient:
    def __init__(self) -> None:
        self._token: str | None = None
        self._expire_at = 0

    # ---------- 底层 HTTP ----------
    def _request(self, method: str, url: str, body: dict | None = None) -> dict[str, Any]:
        headers = {"Content-Type": "application/json"}
        if self._token:
            headers["Authorization"] = self._token
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=45) as resp:
            return json.loads(resp.read().decode())

    def _call(self, method: str, url: str, body: dict | None = None) -> Any:
        delay = 0.5
        last_err: Exception | None = None
        for _ in range(5):
            self._ensure_token()
            try:
                payload = self._request(method, url, body)
            except urllib.error.HTTPError as exc:  # 网络层错误，体里可能带业务码
                detail = exc.read().decode(errors="ignore")
                raise CRMError(f"HTTP_{exc.code}", detail[:300]) from exc
            code = str(payload.get("code"))
            if code == "0":
                return payload.get("data", {})
            if code == "k_op_ec_20003":  # 限流：指数退避
                last_err = CRMError(code, str(payload.get("msg")))
                time.sleep(delay)
                delay = min(delay * 2, 8)
                continue
            raise CRMError(code, str(payload.get("msg")))
        raise last_err or CRMError("k_op_ec_20003", "rate limited after retries")

    # ---------- 鉴权 ----------
    def _ensure_token(self) -> str:
        if self._token and time.time() < self._expire_at - 300:
            return self._token
        if not config.has_credentials():
            raise CRMError("NO_CREDENTIALS",
                           "未配置 CRM_CLIENT_ID / CRM_CLIENT_SECRET，请在 .env 或环境变量中设置")
        url = f"{config.BASE_URL}/auth/v1/appToken"
        data = self._request("POST", url, {
            "clientId": config.CLIENT_ID,
            "clientSecret": config.CLIENT_SECRET,
        })
        if str(data.get("code")) != "0":
            raise CRMError(str(data.get("code")), str(data.get("msg")))
        self._token = data["data"]["accessToken"]  # 自带 T: 前缀，原样使用
        self._expire_at = data["data"].get("expireTime") or int(time.time()) + 7200
        return self._token

    # ---------- 元数据（前缀 /api/data/v1） ----------
    def meta(self, obj: str) -> list[dict[str, Any]]:
        url = f"{config.BASE_URL}/api/data/v1/namespaces/{config.NAMESPACE}/meta/objects/{obj}"
        return self._call("GET", url)["fields"]

    # ---------- 记录查询（前缀 /v1/data） ----------
    def query(self, obj: str, select: list[str], *, conditions: list[dict] | None = None,
              expression: str = "1", offset: int = 0, page_size: int | None = None,
              need_total: bool = False, order_by: list[dict] | None = None) -> dict[str, Any]:
        url = f"{config.BASE_URL}/v1/data/namespaces/{config.NAMESPACE}/objects/{obj}/records_query"
        body: dict[str, Any] = {
            "select": select,
            "offset": offset,
            "page_size": page_size or config.PAGE_SIZE,
            "need_total_count": need_total,
            "query_deleted_record": False,
            "use_page_token": False,
        }
        if conditions:
            body["filter"] = {"conditions": conditions, "expression": expression}
        if order_by:
            body["order_by"] = order_by
        return self._call("POST", url, body)

    def iter_all(self, obj: str, select: list[str], *,
                 conditions: list[dict] | None = None) -> Iterator[dict[str, Any]]:
        """offset 分页全量/增量迭代，按 _updatedAt 升序。"""
        offset = 0
        order_by = [{"field": "_updatedAt", "direction": "asc"}]
        while True:
            data = self.query(obj, select, conditions=conditions, offset=offset,
                              order_by=order_by, need_total=False)
            items = data.get("items", [])
            for item in items:
                yield item
            if len(items) < config.PAGE_SIZE:
                break
            offset += len(items)
            time.sleep(config.REQUEST_INTERVAL)

    # ---------- filter DSL 构造 ----------
    @staticmethod
    def cond_equals(field: str, obj: str, value: Any) -> dict[str, Any]:
        return {
            "operator": "equals",
            "left": {"type": "metadataVariable",
                     "settings": json.dumps({"fieldPath": [
                         {"fieldApiName": field, "objectApiName": obj}]})},
            "right": {"type": "constant", "settings": json.dumps({"data": value})},
        }

    @staticmethod
    def cond_greater(field: str, obj: str, value: Any) -> dict[str, Any]:
        return {
            "operator": "greaterThan",
            "left": {"type": "metadataVariable",
                     "settings": json.dumps({"fieldPath": [
                         {"fieldApiName": field, "objectApiName": obj}]})},
            "right": {"type": "constant", "settings": json.dumps({"data": value})},
        }
