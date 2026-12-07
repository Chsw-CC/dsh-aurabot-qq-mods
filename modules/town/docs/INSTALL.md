# 安装与使用（town 0.10.21）

## 一句话

给她一座会自己运转的城「蓝汐小镇」：7 个分区、92 个地点、约 320 个居民各有作息。时间跟真实时钟走，她会饿会累会花钱，邻居敲门、发消息、当面约她，答应的事到点真的发生；面板可选模型，世界每 10 秒自动刷新。

## 安装

1. 解压，把整个 `town` 目录放到：

   ```
   /var/lib/deepseek-harness/plugins-data/aurabot/modules/town/
   ```

   目录里应该是 `index.js`、`module.json`、`panel.js`、`lib/`、`data/`、`README.md`。

2. 不用重启 dsh-web，约 3 秒自动热加载。首次安装会把 `data/city.json` 复制到数据目录（已有城市绝不覆盖）。

3. 验证：

   ```bash
   curl -s 'http://127.0.0.1:3080/aurabot/api/ext/town/health'
   ```

   返回 `{"ok":true,"source":"town","version":"0.10.23","city":"蓝汐小镇",...}` 即成功。

## 面板

面板 →「蓝汐小镇」：

- 顶部两张设置卡（默认折叠，点「展开」）：功能开关（3 项）、蓝汐小镇用的模型
- 世界图：点地点把她挪过去；右上角「写一篇日记」「刷新」；每 10 秒自动刷新
- 侧栏：她的身体/钱、对话、在场的人、事件卡、日记

## 设置（面板里改，点一下即存）

面板只显示下面 3 个功能开关（开启会增加 token 消耗，建议开启，可让世界运行更加逼真）：

| 设置 | 默认 |
| --- | --- |
| 邻居用模型回话 | 开（关掉零成本，只用本地台词） |
| 让他们现编着说 | 开（关掉用写好的本地台词） |
| 每天写日记 | 开（22 点，一天一次模型调用） |
| 蓝汐小镇用的模型 | 跟随全局（可单独选一个） |

其余玩法（位置感知、作息、搭话、独立会话、身体、天气、小事、有人来找她、新面孔）是小镇的默认能力，
不提供关闭入口，模块侧恒定开启；旧存档里留着的 `false` 也不再生效。

## 工具

| 工具 | 作用 | 谁 |
| --- | --- | --- |
| `look_around` | 看一眼现在在哪 | 她 |
| `walk_to` | 在当前场景里走到某个位置 | 仅主人 |
| `go_place` | 换地方（家 / 公园 / 学院 / 老街 / 江堤 / 北山 / 游乐园） | 仅主人 |
| `choose` | 有事件卡时选项 | 仅主人 |
| `talk_to` | 跟旁边的人说话（不在身边可打电话/发消息） | 她 |
| `who_lives_here` | 这个世界都有谁 | 她 |
| `add_resident` | 往世界里添一个人 | 她（群里需主人在场） |
| `remove_resident` | 让后来的人搬走 | 仅主人 |
| `meet_up` | 主动约人在某处碰面，到点真的去 | 仅主人 |
| `check_self` / `eat` | 看身体账 / 吃东西 | 她 |
| `grant_allowance` | 给零用钱，真进钱包 | 仅主人 |

## 数据

全部写在 `modules-data/town/`，**从不写模块目录**（Aurabot 每 3 秒扫目录，写一次就重载一次）。

| 文件 | 内容 |
| --- | --- |
| `modules-data/town/world.json` | 位置、事件、熟络度、日记、日志、约定 |
| `modules-data/town/residents.json` | 后来搬来的人 + 每日计数 |
| `modules-data/town/city.json` | 城市数据（首次安装从包内复制，之后以这份为准） |
| `modules-data/town/population.json` | 程序化生成的路人 |

备份拷这几个文件；删档删掉它们，重启后自动重建。你改过的 `city.json` 重装模块也不会被覆盖。

## 自检

```bash
cd town && node test/selftest.mjs
```

24 组 359 项，不需要起服务。

## 依赖与能力

无 npm 依赖，不连外部接口，模型只走插件自己的 `api.ask`。声明的能力：

- `filesystem`：只读写 `api.dataDir()` 下那几个 json
- `network`：面板 iframe 请求插件自己的同源路由（模块进程无 fetch）
- `plugin-internals`：`api.core.hub.turnSendersAllOwner` 只读，用来区分是不是主人说话

完整说明见 [README](../README.md)。版权 MIT，见 LICENSE。
