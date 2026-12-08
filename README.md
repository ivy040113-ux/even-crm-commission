# Even Realities · CI 月度预估计提

Sites 后端通过飞书 CRM OpenAPI 读取 InvoiceInfo、发货及售后数据。站点包含总览、发票佣金计提、异常中心、销售与 SKU 规则。

## 计提口径

- 默认选择北京时间的上一个完整自然月。有效的 InvoiceInfo 订单发票按 `invoice_date` 归月。各商品行必须关联原订单行及本发票的实际发货行。跨月发货核实后补入发票所属月。
- 销售归属优先使用 CI 门店。缺门店或销售时，通过原订单关联或唯一订单号补查，使用原订单门店的唯一销售。确认门店后仍缺销售时，也可用本发票关联的计佣订单行核对，所有相关行须指向同一位销售。门店冲突或归属不唯一的单据进入待复核。已配置销售的有效单据可计入佣金，账户类型不限。
- 首包根据原订单的完整 SKU 组合及数量识别，按已发货且计佣的折后商品净额计提。签约费每个 CRM 门店计提一次，归最早达到计提条件的首包发票及其销售。Reorder 按 CI 折后商品净额计提，剔除 VAT 和运费。商品佣金与签约费分别按适用原币记账。
- 人员费率保存时生效，按原订单日期匹配历史版本。费率和人工复核操作均留存审计。
- 退款按 Credit Note 创建月记录，使用原 CI 的币种和费率。匹配无法确认时进入待复核。正向发货记录与负向退款分别保存。

## 数据刷新

页面读取最近完成的月度计提结果，可用「刷新数据」立即更新所选月份。首次查阅的月份会自动进入后台队列，期间显示阶段数据。站点关联的定时任务每小时通过 Sites 服务权限调用 `POST /internal/finance-sync`，推进当前月、上个完整自然月及需要补算的历史月份。每次调用处理一批，收到 `done: true` 后结束本轮。如返回 `retry_after_ms`，等待再试。任务使用 Sites 后端的 CRM 连接，继续现有进度并在整月完成后一次发布结果。

## 构建与验证

使用 Node.js 24 或更新版本。

```bash
npm ci
npm run build
npm test
```

Worker 入口为 `dist/server/index.js`，D1 迁移位于 `drizzle/`。部署使用 Sites 保存的源代码与构建产物。CRM 凭证通过 Sites 后端密钥 `CRM_CLIENT_ID` 和 `CRM_CLIENT_SECRET` 提供。可用 `CRM_NAMESPACE` 配置对象命名空间。

访问线上佣金系统需使用系统账号。首位全局管理员的邮箱、初始密码哈希和密码密钥通过 Sites 环境变量 `APP_ADMIN_EMAIL`、`APP_ADMIN_PASSWORD_HASH`、`APP_PASSWORD_PEPPER` 配置。首位管理员登录后可从账号管理开通其它账号。密码密钥用于验证已有账号，不随普通部署变更。

GitHub 的 `sites` 分支保存 Sites 版本。新 checkout 可运行 `sh scripts/setup-github-sync.sh` 配置提交后自动同步。
