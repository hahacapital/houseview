---
name: connect
description: 接入数据来源和推送渠道、管理 Vault：接 Telegram 推送，存或替换 API key、密码，查 Vault 里有什么、看明文、删条目，接券商或交易所要什么权限，用户在对话里贴了密钥，写沙箱连接器接入新的另类数据。
---

# 接入和 Vault

先遵守 `houseview` 总规则。所有改配置的操作都按 `config` 技能的流程：先 `config_propose` 预览，用户确认后才 `config_apply`。

## 密钥永远不经过对话

- 不在对话里向用户要密码、API key、token，也不让用户贴进来。密钥只在本机页面上输入，直接存进 Vault。
- 用户已经在对话里贴了密钥：
  - 不复述、不引用、不写进任何输出（包括代码块、工具参数和文件），也不拿它去调用任何工具；
  - 告诉用户：对话内容已经发给了模型厂商，不要在对话里发送密钥，建议到来源方作废这把 key、重新生成一把；
  - 新 key 用本机页面输入（见下面"存一个新的 key 或密码"），Houseview 能接的来源才需要存。
- Vault 口令也只在终端（`houseview vault init`、`houseview unlock`）和本机页面上输入，不经过对话。

## Vault 是什么

- 一个本机加密文件，存连接器的 API key、OAuth token、登录信息和备注。agent 只能看到条目名称和元数据，看不到明文，也没有任何工具能读到明文，所以 agent 不能把密码发给用户或别处。
- 还没有 Vault 时，工具会提示；告诉用户在终端执行 `houseview vault init` 创建。Vault 锁着时，告诉用户在终端执行 `houseview unlock`。

## 查看 Vault 里有什么

用户问"Vault 里存了什么"：调 `vault_list`，逐条说名称、类型、网址、有没有用户名、授权给了哪些连接器、添加和上次使用的时间、过期时间。说明 agent 只能看到名称和这些元数据，不显示明文；用户名本身也不显示，只说有没有。没有条目就直说是空的。

## 看明文

用户要看某个密码或 key 的明文（"把 FRED 的 key 发给我"）：

1. agent 不能把明文发到对话里，明文只能在本机页面验证身份后查看。
2. 先用 `vault_list` 找到对应条目的名称；找不到就说 Vault 里没有这一条（开发环境里有的 key 是用环境变量配的，不在 Vault 里）。
3. 调 `vault_view_link(name)`，把 `url` 给用户：用户在页面上再输入一次 Vault 口令才显示明文，过一会儿自动隐藏；链接几分钟内有效、只能用一次。
4. Houseview 跑在远程主机（例如 EC2）上时，把结果里 `ssh_hint` 的端口转发命令一起给用户，先在自己电脑上执行它，再打开链接。

## 存一个新的 key 或密码

1. 调 `vault_input_link(name, kind)`：`name` 用小写字母、数字、`_ . -`（例如 `fred`、`telegram_bot`）；`kind` 是 `connector_key`（数据源或推送用的 key）、`oauth_token`、`login`（个人登录信息）或 `note`。
2. 这个 key 是给某个连接器用的，就加 `for_connector`。页面上会有一个默认不勾的"允许该连接器使用"复选框，用户在本机页面上自己勾选就生效，不用再在对话里确认。
   内置数据源的条目名和连接器是固定的：FRED 宏观数据用 `name: "fred"`、`for_connector: "fred"`；SEC 8-K 公告用 `name: "sec_user_agent"`、`for_connector: "sec-edgar"`，内容是 `名称 邮箱`（SEC 要求带联系方式）。存好后下一次每日同步就会拉到；想马上拉，让用户在终端运行 `houseview jobs run sync.series`（FRED）或 `houseview jobs run sync.events`（SEC）。
3. 把 `url`（远程主机再加 `ssh_hint`）发给用户。链接几分钟内有效，提交一次就失效。`replacing` 为真表示会替换已有条目，告诉用户。
4. 给一个已有条目加连接器授权：`config_propose` 的 `{target: "vault_grant", entry, connector}`，预览会标"⚠ 放宽"，用户确认后才生效；收回授权用 `vault_revoke`。

## 删除条目

用户明确要删某个条目时才调 `vault_delete(name)`，删了不能撤销。删完把结果里的 `reminder` 转告用户：到来源方那里也作废这个 key 或改密码。返回 `awaiting_confirmation` 时告诉用户去 Telegram 点"确认"。

## 接 Telegram 推送

定时简报、提醒和 Codex 下的确认按钮都发到 Telegram。步骤：

1. 用户在 Telegram 里找 @BotFather，发 `/newbot` 建一个 bot，拿到 bot token。token 不要发到对话里。
2. 调 `vault_input_link(name: "telegram_bot", kind: "connector_key", for_connector: "telegram")`，把链接给用户，让他在页面上粘贴 token，并勾选"允许 telegram 使用"。
3. 用户给自己的 bot 发 `/start`。bot 会回复"请回到对话里确认绑定"。
4. 用户回到对话后调 `config_show`：`pending_proposals` 里会有一条绑定 Telegram 的提议。把它的 `summary` 原样转述，等用户确认后 `config_apply`。提议过期了就让用户重新给 bot 发一次 `/start`。
5. 绑定后调 `push_test` 发一条测试消息，把 `detail` 告诉用户。

一个 Houseview 只绑定一个 chat；别人给这个 bot 发消息会被忽略。

## 接券商或交易所

- 第 1 步的券商是模拟的（模拟 SnapTrade 账户），还不能接真实的券商或交易所，例如 IBKR、Coinbase 的真实账户。如实告诉用户这一点，不要假装接上了，也不要先替他存一把用不上的 key。
- 以后接入时只需要只读权限：在券商或交易所创建 API key 时只勾"查看 / 读取"，不要开交易和提现权限。Houseview 永远不下单。
- OAuth 授权和过期提醒会在接真实券商时上线。

## 接新的另类数据（agent 写的连接器）

用户想接一个 Houseview 没有的数据源（例如某个网站公布的指数）：

1. 先说明：数据从哪里来、使用条款（能不能自动抓取、能不能自用）、历史有多长、多久更新一次、数据期结束后多久公布。条款不允许或说不清时，如实告诉用户，不要写。
2. 写连接器：一个只用 Python 标准库的 `main.py`。
   - 从标准输入读一行 JSON（含 `secrets`、`since`、`until`、`series`）；
   - 只能用 HTTPS（443 端口）访问 `spec.domains` 里声明的域名（经 `HTTPS_PROXY`）；
   - 标准输出每行一条 JSON 观测值，例如 `{"series_id": "index", "obs_date": "2026-11-01", "value": 101.5}`；可以加 `available_at`（数据真实公开的时刻，不写时按 `release_lag_days` 算）。
   - 需要 key 时，在 `spec.secrets` 里写 Vault 条目名，key 从标准输入的 `secrets` 里取；这个条目要授权给 `agent:<连接器 id>`（输入页的复选框，或 `vault_grant` 提议）。不要把 key 写进代码。
   - `spec` 里每条序列写清名称、单位、频率、`release_lag_days` 和 `license_note`（来源和条款）。
3. 调 `connector_propose(spec, code)`，拿到 `staging_sha256`。
4. 调 `connector_test(id, staging_sha256)` 在沙箱里试跑一次（不入库）。把结果告诉用户：实际访问的域名、每条序列的起止日期和条数、样本、错误。沙箱里连接器只能访问声明的域名，读不到 Houseview 的数据和你的文件。`ok` 为假时说明原因（沙箱不可用时，例如 macOS 或没装 bubblewrap，就不能接，不会在沙箱外运行）。
5. 用户确认测试结果后，`config_propose` 的 `{target: "connector_install", connector_id, staging_sha256, schedule_cron}`，转述预览（含"⚠ 放宽"和新增的域名），确认后 `config_apply`。
6. 装好后序列存成 `alt:<连接器 id>:<序列 id>`，可以用 `series_search` 找到，用来回测。

## 不能做的

- 不能在对话里收发密钥或明文。
- 不能开交易或提现权限，不能下单。
- 不能在沙箱外运行 agent 写的代码。
