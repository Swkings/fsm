<h1 align="center">
  <img src="./docs/images/fsm.svg" width="100%" alt="FSM · Go 有限状态机">
</h1>

<p align="center"><strong>Go 泛型有限状态机库，内置实时状态图、转移追踪和历史回放。</strong></p>

<p align="center">
  <a href="#quickstart">快速体验</a> ·
  <a href="#trace">Trace</a> ·
  <a href="#replay">Replay</a> ·
  <a href="#generator">代码生成</a> ·
  <a href="#async">异步队列</a> ·
  <a href="#discovery">服务发现</a> ·
  <a href="#mcp">MCP</a> ·
  <a href="./docs/guide.md">开发指南</a>
</p>

[![实时状态图。角色落地后从 IN_AIR 回到 IDLE，左侧列出 7 个可用事件，右侧显示当前 Payload](./docs/images/realtime.png)](./docs/images/realtime.png)

图中角色刚刚落地。绿色虚线标出上一次转移，`LAND` 让角色从 `IN_AIR` 回到 `IDLE`。左上角的 **Active Event** 列出接下来可以触发的 7 个事件，蓝色箭头指向各自的目标状态。

<a id="quickstart"></a>

## 快速体验

准备好 [Go 1.26.2 或更高版本](./go.mod)，在仓库根目录运行下面的命令。Web 前端已内嵌，示例用本地 JSONL 保存记录，无需安装 Node.js 或启动数据库。

```bash
go run ./examples/generated
```

打开 **[http://127.0.0.1:5005](http://127.0.0.1:5005)**。[角色示例](./examples/generated/player.fsm)包含 **9 个状态、11 种事件、32 条转移**，每隔 3～5 秒随机触发一个合法事件。你可以拖动、缩放状态图，悬停查看节点，或将图导出为 PNG。

**接入自己的 Go 项目**时，只需安装库。可视化、存储和 MCP 都可按需开启。

```bash
go get github.com/swkings/fsm
```

<details>
<summary><strong>展开 Go 示例与三阶段 Handler 流程图</strong></summary>

将下面的代码保存为 `main.go`，运行 `go run main.go`。这段代码只在终端打印一次转移结果，不启动 Web 服务。

```go
package main

import (
    "encoding/json"
    "fmt"

    "github.com/swkings/fsm"
)

type Player struct{ TargetHealth int }

func (p *Player) JSON() ([]byte, error) { return json.Marshal(p) }
func (p *Player) DisplayName() string   { return "示例角色" }
func (p *Player) Category() string      { return "player" }

func main() {
    player := &Player{TargetHealth: 200}
    machine := fsm.NewFSM("PlayerAction", "IDLE", player)
    defer machine.Close()

    hit := fsm.Handler[*Player]{
        Handler: func(m *fsm.FSM[*Player], _ ...any) error {
            m.Payload.TargetHealth -= 18
            return nil
        },
    }
    machine.SetTransitions(fsm.NewTransitionItem("HIT_LIGHT", "IDLE", "ATTACK_LIGHT", hit))

    trace, err := machine.ProcessEvent("HIT_LIGHT")
    if err != nil {
        panic(err)
    }
    fmt.Println(trace.FromState, trace.FinalState, player.TargetHealth)
    // IDLE ATTACK_LIGHT 182
}
```

示例只使用了中间的 `Handler`。需要前置校验和后续处理时，可以像[仓库门示例](./examples/basic/main.go)一样，为同一条转移配置三个阶段，共享一份泛型 Payload。

[![仓库门收到 open 事件，依次校验权限、开门、记录完成阶段，成功后提交 opened](./docs/images/handlers.svg)](./docs/images/handlers.svg)

运行 `go run ./examples/basic` 可看到 `stages=[before handler after]`。任一阶段返回错误，FSM 不提交目标状态。已修改的业务数据需要自行回滚或补偿。

[事件参数与错误处理](./docs/guide.md#handlers) · [将实例注册到 Web 服务](./docs/guide.md#server)

</details>

<a id="trace"></a>

## Trace · 一次轻击改了哪些数据？

在角色示例的 Web 页面展开底部 **Trace**，右键一条记录，选择 **查看 FSM 数据**。左右两份快照分别记录事件处理前后的状态与 Payload。可以按事件、时间或错误筛选，也可以按耗时排序。

下图的 `HIT_LIGHT` 让角色从 `IDLE` 进入 `ATTACK_LIGHT`。目标生命值从 **200 降到 182**，角色体力从 **100 降到 90**。示例随机选择事件和伤害值，每次运行的结果可能不同。

[![轻击事件的入口和出口快照，目标生命值减少 18，角色体力减少 10](./docs/images/trace.png)](./docs/images/trace.png)

<a id="replay"></a>

## Replay · 回到任意一条历史记录

切换到 **Replay**，展开 Trace 并点选一条记录。状态图和右侧 Payload 会一起回到当时的快照。下图选中了上面的轻击事件。点击 **播放** 可以按顺序查看后续事件，回放不会再次执行 Handler。

[![Replay 选中 HIT_LIGHT 历史记录，同步展示当时的状态图和 Payload](./docs/images/replay.png)](./docs/images/replay.png)

示例按[默认配置](./examples/generated/config.yaml)将记录写入 `data/fsm/generated-player.jsonl`。按 `Ctrl+C` 停止后重新运行，角色会从最近一次成功保存的状态继续。业务应用也可以用稳定的业务键恢复对应实例。

<details>
<summary><strong>挂载历史数据源</strong> · 本地或 SSH/SFTP 目录、MySQL、Redis</summary>

在 **设置 → 数据源发现** 中连接已有存档。业务进程负责写入记录，回放页面可以挂载多个数据源。[配置存储与恢复](./docs/guide.md#store) · [回放 API](./docs/guide.md#replay)

[![数据源发现页面，可选择本地 JSONL、SSH/SFTP、MySQL 或 Redis](./docs/images/sources.png)](./docs/images/sources.png)

</details>

<a id="generator"></a>

## 用 YAML 生成 Go 状态机

以 [`player.fsm`](./examples/generated/player.fsm) 中的 `IDLE -> HIT_LIGHT -> ATTACK_LIGHT` 为例，生成器为这条规则创建了[独立的 Handler 文件](./examples/generated/player/handlers/s_IDLE_e_HIT_LIGHT.go)。再次生成时，工厂和枚举随定义更新，已有的 Payload 和转移 Handler 默认保留。

[![从 player.fsm 的轻击规则生成 Go 工厂、枚举、Payload 和独立的处理文件](./docs/images/generator.svg)](./docs/images/generator.svg)

```bash
go run gen/main.go \
  -fsm ./examples/generated/player.fsm \
  -out ./examples/generated
```

[生成器参数与模板](./docs/guide.md#generator) · [查看生成的工厂](./examples/generated/player/fsmfactory.go) · [导出 Graphviz 或 Mermaid](./docs/guide.md#export)

<a id="async"></a>

## 异步队列 · 让紧急事件先出队

同一实例一次处理一个事件。`ProcessEvent` 直接执行，实例忙时返回 `ErrorEventProcessing`。用 `SubmitEvent` 排队时，可以设置优先级和有效期，也可以取消事件、接收结果通知。

在[异步示例](./examples/async/main.go)中，`direct` 正在执行，`low` 先入队，`high` 后入队。当前 Handler 执行完毕后，`high` 先于 `low` 执行。同一优先级按提交顺序执行。

[![事件调度时序图，先完成 direct，再执行 high，最后执行 low](./docs/images/queue.svg)](./docs/images/queue.svg)

运行 `go run ./examples/async` 可看到 `order=[direct high low]`。[查看取消、超时与通知用法](./docs/guide.md#async)

<a id="discovery"></a>

## 服务发现 · 跨进程查看状态

聚合服务通过 HTTP 注册中心或业务进程的可视化地址发现实例，按目录展示并定期拉取状态。图中接入了两个独立进程，选中的 Worker 已经从 `idle` 经过 `running` 到达 `done`。

[![聚合页的左侧目录同时列出远程 Worker 和角色实例，底部展示 start 与 finish 两条转移](./docs/images/discovery.png)](./docs/images/discovery.png)

先停止占用 5005 端口的角色示例，再运行 `go run ./examples/discovery`，即可体验 Worker 的[服务发现与远程采集](./docs/guide.md#discovery)。

<details>
<summary><strong>复现图中的双进程视图</strong></summary>

保持服务发现示例运行。将[角色配置](./examples/generated/config.yaml)复制到仓库根目录，命名为 `player.local.yaml`，把可视化端口改为 `15005`。在另一个终端运行以下命令。

```bash
go run ./examples/generated -config player.local.yaml
```

打开[聚合页面](http://127.0.0.1:5005)，在 **设置 → 服务发现** 中填写配置 ID `player` 和地址 `http://127.0.0.1:15005`，点击 **添加发现配置**。

[![服务发现页同时接入本地注册中心和角色服务地址，两个发现源均已成功注册](./docs/images/registry.png)](./docs/images/registry.png)

</details>

<a id="mcp"></a>

## 通过 MCP 查询在线实例

角色示例提供 Streamable HTTP 端点 `http://127.0.0.1:5006/mcp`。连接支持 MCP 的客户端后，可以让助手查询「角色现在是什么状态？最近三次转移分别由什么事件触发？」

下图摘自三个只读工具的实际返回结果。先用 `fsm_list` 找到实例 ID，再用 `fsm_get` 读取状态、Payload 和可用转移，最后为 `fsm_traces` 指定 `limit: 3` 查询最近三条记录。

[![MCP 查询结果，角色经历死亡、复活和重击，当前为 ATTACK_HEAVY，体力为 80](./docs/images/mcp.svg)](./docs/images/mcp.svg)

[查看 MCP 参数与配置](./docs/guide.md#mcp) · [完整示例](./examples/README.md) · [开发指南](./docs/guide.md) · [MIT 许可](./LICENSE)

> Web 页面和 MCP 可以读取业务数据。对外提供服务前，请配置身份认证和访问控制。
