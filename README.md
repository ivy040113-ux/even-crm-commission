# CRM 销售佣金系统（本地全栈版）

以飞书 aPaaS OpenAPI 为数据源的销售佣金结算系统。Python 后端使用 SQLite，Excel 导出依赖 openpyxl。原生 HTML/CSS/JS 管理台通过本地后端访问数据。

## 一、快速开始

在工程目录中使用 Python 3.10 或更新版本。

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python app.py
```

浏览器访问 `http://127.0.0.1:8765`。

正式 CRM 凭证通过环境变量或工程根目录的 `.env` 设置。可以复制 `.env.example` 为 `.env`，再填写 `CRM_CLIENT_ID` 和 `CRM_CLIENT_SECRET`。系统环境变量优先。`.env` 已被 `.gitignore` 忽略。

启动后可在页面点击「同步 CRM」更新本地数据库，再从「财务工作台」和「月度结算」复核应计及批次。

正式结算按订单原币计提商品佣金。回款以订单头的付款状态及最终回款日期为准，每个结算月仅纳入该月已付清的合格订单。升级前生成的草稿需重建后再确认。下方的 MVP 计算与接口说明用于查阅旧试算链路。

> 默认端口 8765；若该端口已被本机其他服务占用，会自动顺延到 8766、8767…… 并在启动日志打印实际访问地址，也可用 `CRM_HTTP_PORT=端口号` 显式指定。

## 二、系统结构

```
crm_commission_app/
├── app.py                # 启动入口
├── .env.example          # 凭证模板（真实值放 .env，已 gitignore）
├── backend/
│   ├── config.py         # 环境变量/.env、命名空间、币种与分页参数
│   ├── crm.py            # OpenAPI 客户端：鉴权、records_query、meta、限流退避、分页迭代
│   ├── database.py       # SQLite 建表/upsert/取值兼容，含 SKU 规则种子
│   ├── sync.py           # 按 _updatedAt 高水位增量同步（greaterThan 不支持时自动全量兜底）
│   ├── classifier.py     # SKU 精确+前缀判型、4+6 / 4+11+1 首包套装分型
│   ├── commission.py     # 首单/复购判定 + sales_staff 两档费率 → 逐行佣金
│   └── api.py            # ThreadingHTTPServer：JSON API + 静态托管
├── web/                  # 管理台（看板/订单/订单行/佣金结果/SKU 规则）
└── data/commission.db    # 首次运行自动生成（已 gitignore）
```

## 三、数据与计算口径（MVP 核心主链路）

1. **同步落库**：`sales_staff → customer → order → order_details`，原始 JSON 入 `raw_object`，关键字段抽取到业务表；以 `_updatedAt` 毫秒时间戳为高水位，再次同步只拉增量，幂等 upsert 可重复执行。
2. **SKU 判型**：精确 SKU 优先、其次最长前缀匹配，区分计佣主品 / 备用框 / 赠品 / 道具 / 试戴套 / 配件 / 包装物料 / 未归类；规则在「SKU 规则」页可改（是否计佣、品类、角色、备注），改完重算即可。
   已按用户提供的库存表 `inventory_export_1.csv`（Shopify 导出，按 Title 归类）生成规则包并合入 `database.py` 种子：`1011*`→G1 眼镜主品、`10210005/06/07/20/23`→G1 夹片主品、`10210025`→G1 夹片包主品、`1021/1020*` 其余→陈列道具、`3011/3012/3021/3030/3031/3036/3037*`→包装物料、`2021/2062/2071/3042*` 与 `S200C1/S200E5/B210C1*`→配件（不计佣）、`10200016/17`→赠品、`99990004`→道具（避免被 9999 前缀误判为备用框）。对已有数据库执行 `python3 scripts/apply_inventory_rules.py` 可写入/升级种子规则（不影响管理台自建规则）。
3. **首包 vs 复购**：按客户在本地库中最早的一单标记为首包，其余为复购（同时保留 `customer.customer_order_count` 备查）。
4. **佣金计算**：
   - 仅计佣主品计费；道具/赠品/备用框记为剔除行（佣金 0，保留审计痕迹）；未归类 SKU、缺销售/缺单价/缺费率进异常或未知队列。
   - 费率取 `sales_staff.starter_kit_commission`（首包）/ `reorder_commission`（复购），小数存储（0.08 = 8%）。
   - 金额默认用订单行 USD 单价 × 数量（缺 USD 时退回原币并在原因列标注 `FCY_FALLBACK`）；可用 `CRM_COMMISSION_CURRENCY=FCY` 切换原币口径。
   - 每次计算生成一个 `commission_run` 批次与逐行 `commission_result`，可追溯、可重算，历史批次保留。

## 四、主要 HTTP 接口（同源，供前端或外部调用）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 凭证是否配置、命名空间、币种 |
| GET | `/api/sync/status` / POST `/api/sync` | 同步状态 / 触发后台同步 |
| GET | `/api/db/stats` | 表计数、高水位、最近同步日志 |
| GET | `/api/orders`、`/api/orders/{id}` | 订单列表（搜索）/ 订单含明细 |
| GET | `/api/lines` | 订单行，支持 SKU/销售过滤，返回实时判型 |
| GET | `/api/staff`、`/api/customers`、`/api/sku-rules` | 主数据与规则 |
| PUT | `/api/sku-rules` | 修改判型规则 |
| POST | `/api/commission/run` | 执行佣金计算，返回批次汇总 |
| GET | `/api/commission/runs`、`/results`、`/summary` | 批次、逐行结果、按销售/品类汇总 |

## 五、边界与后续

- 当前为**单机本地版**，数据在本机 SQLite，不含登录鉴权与多用户协作；监听 `127.0.0.1`，不对局域网开放。
- 旧版曾于 2026-11-25 完成首次全量同步：销售 20、客户 616、订单 18,600、订单行 56,931（接口返回 57,529 条，重复 ID 按主键去重）；正式库订单行数量/单价完整度 100%、销售顾问覆盖 92.7%、SKU 覆盖 98.2%。库存表规则包归类后最新批次 run3：正常计佣 39,253 行、佣金合计 **306,883.77 USD**（G2 眼镜 218,202.26 + R1 戒指 46,002.08 + G2 夹片 13,759.23 + G1 眼镜 25,834.82 + G1 夹片 2,717.67 + G1 夹片包 367.71）。
- 仍需业务确认的两类队列（系统已隔离、不计佣、不报错）：①**未归类仅剩 1,145 行** = 空 SKU 1,015 行 + `S200H1XXXX` 130 行（库存表中也没有该品名）；②**异常 10,994 行**，含费率为空的销售、4 个不在销售人员表中的顾问 ID、无销售顾问行，需 CRM 主数据治理后消除。G1 主品暂沿用与 G2 相同的两档费率口径，如需差异费率请在「SKU 规则」或销售主数据中调整。
- 早期开发租户（TenantID 652751746）的数据库备份在 `data/commission_dev_tenant_backup.db`，与正式库物理隔离，不参与任何计算；不需要可直接删除。
- 订单页已对齐 CRM 列表信息结构：订单号（附 CRM ID）、客户名称+邮箱、眼镜/戒指数量、付款/发货、原币总额+币种（附 USD）、国家、签约主体、下单时间，支持订单号/客户名/邮箱搜索与国家、签约主体筛选。lookup 字段（`customer_country`/`sales_entity`/`total_currency_fcy_1`）只回 `_id`，同步时先刷新 `country/sales_entity/currency` 字典（`lookup_dict` 表）再解析显示名。老库升级执行 `python3 scripts/backfill_order_extras.py`：刷新字典并全量回填订单新字段（增量同步无法补历史）。2026-11-25 回填后覆盖：邮箱 18,574/18,604、国家 17,714、主体 7,621（CRM 中老订单 `sales_entity` 本身为空）、币种 100%。
- MVP 仅覆盖核心主链路；PI/CI 发票回款、售后退款冲减、结算单生成、结果回写 CRM、PDF 留档、定时调度为后续迭代（OpenAPI 写接口与发票字段已在对接文档备齐）。
- 触发限流会自动指数退避；请求间隔可由 `CRM_REQUEST_INTERVAL` 调整。
