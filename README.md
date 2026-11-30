# CRM 财务佣金结算 · Sites 版

这是仅在 ChatGPT Sites 上运行的财务工作台。原生页面由 Worker 托管，服务端通过飞书 CRM OpenAPI 分页读取订单、付款发票和售后。Worker 内存短暂复用读取结果，页面不需要把 CRM 数据保存到本地或手动执行全量同步。

## 财务口径

- **订单应计佣金**与**应结销售佣金**是两个独立页面：前者按 CI 日期所在月归集，后者在订单全额回款月形成应结预览。
- 两个页面共用 `worker/commission-engine.js`：销售归属取原订单行；首包保留计佣主品及特殊 RF 规则；Reorder 的商品行均进入计佣范围，VAT、运费不作为商品计佣。
- 同一“订单＋销售”使用确定性 `commission_id`，CI 应计明细、实际回款应结结果及历史批次关联到 `commission_ledger`，CI 明细分行保存在 `commission_accrual_entry`。
- 非 USD 订单使用原币单价和折扣，只有进入应结预览时换算成销售结算币种。
- 回款资格以订单头和最终回款日期为准。选择应结月份后，只考虑该月回款的订单。
- 打开页面时自动检查 CRM。已完成的结果先显示，页面可见时每 60 秒检查一次增量。
- 费率、汇率、人工复核、统一佣金台账、预览任务、退款调整和审计保存在 Sites 的 D1。

趋势按所选应结月往前展示 12 个月，以订单原币分别汇总商品佣金。没有合格订单的已计算月份显示 0。初次读取时优先准备所选月，再按期处理历史。

异常中心先筛选所选月已核对订单，再分页显示。四类为订单与商品、人员与结算规则、回款待核对、退款与调整。缺最终回款日期的已付订单标记为未归期。

预览索引、订单计算结果与统一佣金台账保存在 Sites D1。预览任务分步推进，支持刷新页面后继续。当前版本提供自动预览与 Excel 导出，不生成正式月结批次；确认、锁定和登记支付接口处于停用状态。

## 构建与验证

使用 Node.js 24 或更新版本运行：

```bash
npm ci
npm run build
npm test
```

构建结果在 `dist/`，Worker 入口为 `dist/server/index.js`。D1 初始迁移在 `drizzle/`。Sites 保证访问权限，应用接口另要求 Sites 提供的登录身份。

在 Sites 运行时密钥中配置 `CRM_CLIENT_ID` 和 `CRM_CLIENT_SECRET`。CRM 对象命名空间可通过 `CRM_NAMESPACE` 配置。仓库、浏览器和产物中只保留变量名。

## 同步到 GitHub

GitHub 仓库的 `sites` 分支保存此版本的前后端源码、数据库迁移和测试。现有 `main` 分支保存早期 Python 版。

新 checkout 登录 GitHub 后运行一次 `sh scripts/setup-github-sync.sh`。之后在本地 `main` 或 `sites` 分支提交代码时，Git 会自动推送到 GitHub 的 `sites` 分支。Sites 发布和运行数据由站点独立管理。
