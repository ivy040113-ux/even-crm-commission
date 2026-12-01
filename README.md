# Even Realities · CI 月度预估计提

Sites 后端通过飞书 CRM OpenAPI 读取商业发票、发货及售后数据。站点包含总览、发票佣金计提、异常中心、销售与 SKU 规则。

## 计提口径

- 默认选择北京时间的上一个完整自然月。有效 B2B／OP 订单型 CI 按创建时间 `_createdAt` 归月。各商品行的发货数量、日期及关联确认后才计提。跨月发货补入发票创建月。
- 销售归属来自 CI 门店。原订单及商品行用于确认首包／Reorder、SKU 和历史费率。已配置销售进入汇总。关联不完整或不唯一的单据进入待复核。
- 首包按已发货且计佣的折后商品净额计提，首张合格且含计佣商品的 CI 计一次签约费。Reorder 按 CI 折后商品净额计提，剔除 VAT 和运费。商品佣金与签约费分别按适用原币记账。
- 人员费率保存时生效，按原订单日期匹配历史版本。费率和人工复核操作均留存审计。
- 退款按 Credit Note 创建月记录，使用原 CI 的币种和费率。匹配无法确认时进入待复核。正向发货记录与负向退款分别保存。

## 数据刷新

进入月份时，站点分批读取 CRM 并自动计算。翻页、筛选和导出读取同一份已完成的月度快照。刷新期间继续显示最近完成的结果。总览后台准备尚无快照的历史月份，并重新检查可能跨月发货的历史记录。

## 构建与验证

使用 Node.js 24 或更新版本。

```bash
npm ci
npm run build
npm test
```

Worker 入口为 `dist/server/index.js`，D1 迁移位于 `drizzle/`。部署使用 Sites 保存的源代码与构建产物。CRM 凭证通过 Sites 后端密钥 `CRM_CLIENT_ID` 和 `CRM_CLIENT_SECRET` 提供。可用 `CRM_NAMESPACE` 配置对象命名空间。线上只允许站点所有者访问。

GitHub 的 `sites` 分支保存 Sites 版本。新 checkout 可运行 `sh scripts/setup-github-sync.sh` 配置提交后自动同步。
