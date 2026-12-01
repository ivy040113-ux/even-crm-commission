# CRM 发票佣金计提 · Sites 版

这是在 ChatGPT Sites 上运行的佣金计提工作台。页面由 Worker 托管，服务端通过飞书 CRM OpenAPI 只读查询订单、CI、商品行、售后单、Credit Note 和退款明细。CRM 凭证只存在于 Sites 服务端密钥中。

## 当前核算口径

- 页面固定为 **总览、发票佣金计提、异常中心、销售与 SKU 规则**。
- 仅统计有效 OP／2B 订单的订单型 CI；CE、测试单、售后单、已取消 CI 和已取消订单不形成正向计提。
- 以 CI `_createdAt` 的中国时区自然月作为计提月，不使用订单月、`invoice_date`、付款状态或回款月。
- CI 按实际发货商品行计算；销售归属取原订单商品行。首／复购由客户原订单判断，费率按原订单日期和历史快照选取。
- 首包签约费只在第一张有效且含计佣商品的 CI 上形成一次；首包全退时形成一次性签约费冲回。
- 售后退款按 Credit Note 创建月形成独立的负向记录，不改写原 CI 的正向台账。
- 普通 Invoice、PI、订单头付款状态、实际应付、支付批次、汇率换算和月结锁定均不参与当前计算。

## 统一台账

`drizzle/0005_invoice_accrual_only.sql` 新增 `invoice_commission_entry`，记录三类数据：

- `ci`：CI 发货计提；
- `refund`：商品退款冲减；
- `signing_reversal`：首包全退后的签约费冲回。

同一“订单＋销售”使用确定性的 `commission_id`。每条记录保存来源、期间、原币、费率、规则版本、异常和商品行明细，支持重算和 Excel 导出。

早期迁移继续保留，以避免破坏性删除线上历史数据；当前运行代码不再引用旧结算台账。

## 退款关联

有效退款链为 `after_sales_order + credit_note + refund_details`，Credit Note 的 `active` 和 `used` 状态均可参与。退款通过以下证据回溯原 CI：

1. 原订单及原 CI 计提台账；
2. CI 商品行快照和原订单行销售；
3. 退款 SKU 与 CRM SKU 的直接对应或别名；
4. 商品标题、数量及折后金额的唯一匹配。

运费和税不冲商品佣金；价格调整、缺原 CI、缺销售、多候选或无法唯一分摊时进入异常中心，不自动平分、不虚构负数。别名可在“销售与 SKU 规则 → 退款 SKU 别名”维护。

## 首包配置

`worker/starter-kit.js` 保存 `4+6` 和 `4+11+1` 模板及 `starter-kit-scope-v2` 版本。两类首包均要求英文、法文折页各 1 件；Reserved Frame 分别为 6 和 11，Gift-ambassador frame 分别为 0 和 1。模板差异需要人工复核，复核记录包含模板版本和差异快照。

## 同步与历史初始化

- 查看总览、计提或异常页会重算所选月；“同步所选月”使用全新 CRM 查询再重算。
- “同步全部历史”先定位最早 CI／Credit Note 月份，再由浏览器逐月调用服务端重算，直至当前月。每次请求只处理一个月，避免全量数据在单个请求中超时；中断时已完成的月份会保留，可重新执行。
- 生产首次发布需确认 `0005_invoice_accrual_only.sql` 已应用，再执行全部历史同步。重算只写本地计提台账，不修改 CRM。

## 构建与验证

使用 Node.js 24 或更新版本：

```bash
npm ci
npm run build
npm test
```

构建结果位于 `dist/`，Worker 入口为 `dist/server/index.js`。测试覆盖 CI 创建月、首包签约费、费率快照、多销售异常、旧 SKU 退款匹配、`used` 状态、缺原 CI 异常、首包全退冲回和 XLSX 结构。

在 Sites 运行时密钥中配置 `CRM_CLIENT_ID` 和 `CRM_CLIENT_SECRET`；对象命名空间可通过 `CRM_NAMESPACE` 配置。仓库、浏览器和导出文件中只保留变量名，不保存密钥。

## 同步到 GitHub

GitHub 仓库 `ivy040113-ux/even-crm-commission` 的 `sites` 分支保存此前后端源码、迁移和测试，`main` 分支保留早期 Python 版。

新 checkout 登录 GitHub 后运行一次：

```bash
sh scripts/setup-github-sync.sh
```

提交前需完成构建和测试。Sites 发布与运行数据由站点独立管理。
