# workbuddy2opencode

[English](README.md) | 简体中文

把 WorkBuddy AI 接入 [opencode](https://opencode.ai) 的模型提供方插件。它同时支持国际版
(`workbuddy`) 和国内版 (`workbuddy-cn`) 两个网关，并维护一个账号池，按每个请求挑选可用的
账号，失败时自动切换。

不需要 API key。如果本机已登录 WorkBuddy 桌面端，插件会直接读取它的凭据；否则可以用
`opencode auth login` 在浏览器里登录。

## 安装

```bash
npm install -g workbuddy2opencode
```

在 `~/.config/opencode/opencode.json` 里注册：

```json
{
  "plugins": ["workbuddy2opencode"]
}
```

## 登录

```bash
opencode auth login workbuddy
```

支持两种方式：粘贴 `token|uid|base` 形式的访问令牌，或在浏览器里完成登录。

## 账号池

连接多个账号后，插件会按每个请求自动选择账号。排序规则是：可用账号优先，其次是用 72 小时
内到期的积分，然后是余额更大的账号，最后是更新的令牌。遇到积分耗尽 (`14018` / 402)、限流
(`429`)、或该账号无法使用某个模型 (`11102`) 时，请求会换到下一个账号重试。普通 5xx、鉴权
错误和渠道校验不会触发切换，避免重复计费。

用 `workbuddy_pool` 工具管理账号：`op=list`、`op=exclude`/`op=include`、`op=refresh`、
`op=switch`。设置 `WORKBUDDY_POOL=0` 可以关闭自动选择和失败切换。

## 命令行

```bash
w2o status          # 当前账号、账号池状态、缓存积分
w2o quota [intl|cn] # 查询余额
w2o pool            # 列出账号池缓存
w2o login           # 运行 opencode auth login workbuddy
w2o doctor          # 检查 Node、凭据、配置目录和网关
w2o version
```

## 文档

完整说明、工具、环境变量和开发流程见英文 [README](README.md)。

## 许可证

MIT，见 `LICENSE`。本项目 fork 自
[opencode-workbuddy-connect](https://github.com/leezone/opencode-workbuddy-connect)
(作者 leezone，同样使用 MIT 许可证)。
