# FSM 开发指南

[返回首页](../README.md) · [运行示例](../examples/README.md) · [配置定义](../config/config.go)

| 任务 | 参考 |
| --- | --- |
| 编写状态机 | [Handler 与 Trace](#handlers) · [异步事件](#async) · [YAML 生成代码](#generator) |
| 接入业务进程 | [统一服务](#server) · [持久化与恢复](#store) · [MCP 查询](#mcp) |
| 查看运行数据 | [实时可视化](#visualization) · [历史回放](#replay) · [多进程聚合](#discovery) |
| 集成与扩展 | [导出状态图](#export) · [包与接口迁移](#packages) |

下文命令均在仓库根目录运行。Go 片段沿用[角色示例](../examples/generated/main.go)中的 `player` 和 `types` 包，`machine` 表示已配置转移规则的实例。只使用核心库时，无需启动 HTTP 服务或配置数据库。

<a id="handlers"></a>

## Handler 与转移追踪

手写状态机时，用 `fsm.NewFSM(name, initial, payload)` 创建实例，再用 `SetTransitions` 注册规则。每条规则由源状态和事件唯一确定，同一组合重复注册会触发 panic。完整写法见[仓库门示例](../examples/basic/main.go)。

Payload 实现 `fsm.IPayload`。传入指针后，调用方和三个处理阶段共享同一份业务数据。

| 方法 | 用途 |
| --- | --- |
| `JSON() ([]byte, error)` | 生成快照、追踪和持久化使用的 JSON |
| `DisplayName() string` | 指定实例显示名称，留空时页面显示 FSM 名称 |
| `Category() string` | 指定目录，例如 `orders/checkout`，允许留空 |

### 处理事件

下面的[角色工厂](../examples/generated/player/fsmfactory.go)已注册转移规则。角色初始状态为 `IDLE`，重击后进入 `ATTACK_HEAVY`，目标血量从 100 降至 75。

```go
payload := &types.Payload{Name: "示例角色", TargetHealth: 100, Stamina: 100}
machine := player.NewFSMPlayerAction(payload)
defer machine.Close()

trace, err := machine.ProcessEvent(types.EventEnum.HIT_HEAVY, types.AttackParams{Damage: 25})
if err != nil {
    return err
}
fmt.Println(trace.FromState, trace.FinalState, payload.TargetHealth)
```

`ProcessEvent(event, params...)` 和 `ProcessEventWithContext(ctx, event, params...)` 会把业务参数传给 [Handler](../handler.go)。三个可选阶段的签名均为 `func(*fsm.FSM[T], ...any) error`，不使用参数时可写 `_ ...any`。

| 顺序 | 阶段 | 常见用途 |
| --- | --- | --- |
| 1 | `BeforeHandler` | 校验权限和前置条件 |
| 2 | `Handler` | 执行业务操作，例如[检查攻击参数并扣减血量](../examples/generated/player/handlers/logic.go) |
| 3 | `AfterHandler` | 更新派生数据、清理临时资源 |

三个阶段全部通过且上下文仍有效，FSM 才提交目标状态。任一阶段返回错误时停止后续处理，错误写入 `TransitionTrace`。**已修改的 Payload 和外部业务数据不会自动回滚**，需要事务或补偿时由业务代码处理。

### 读取状态与排查失败

- `machine.GetEventUnderState(machine.GetCurrentState())` 返回当前状态允许的事件。
- `machine.Metadata()` 返回实例 ID、转移 ID、名称、描述、上一状态与事件、当前状态、处理中事件和序列化的 Payload。序列化失败时检查 `PayloadError`。
- 进入事件处理流程后，Trace 用 `EntryMetadata` 和 `ExitMetadata` 保存执行前后的独立快照，包含深拷贝的 Payload JSON。对比 `ToState` 和 `FinalState` 可以区分预期目标和实际结果。
- 同一实例同时只执行一个事件。Handler 内重入或其他 goroutine 在实例忙时直接调用会返回 `fsm.ErrorEventProcessing`。需要等待执行时可[提交到队列](#async)。
- `SetCurrentState` 直接修改状态。若提交时发现当前状态已偏离原状态，转移返回 `fsm.ErrorStateChanged`，保留外部修改。

需要人工纠正状态并保留记录时，用 [`machine.ForceTransition(toState, updaters...)`](../forcetransition.go)。它跳过事件规则和三个 Handler，依次运行可选的 `func(T) error`，全部成功才提交。Trace 标记为 `fsm.OperationByManual`，事件为空。已绑定 Store 时也会保存这次转移。

<a id="async"></a>

## 异步事件队列

`SubmitEvent` 接收事件和调度选项。需要传入攻击伤害等业务参数时使用同步的 `ProcessEvent`。运行 [`go run ./examples/async`](../examples/async/main.go) 可观察调度顺序和取消通知。

争取执行权时，队列会为已到达的直接调用让行，随后先处理高优先级、再处理低优先级事件。同一优先级按提交顺序执行，已经开始的 Handler 不会被抢占。默认优先级为高，排队时间不限。`machine.PendingEventCount()` 分别返回高、低优先级的待执行数量。

**只提交事件**时省略上下文和通知通道，返回的回执为 `nil`。返回值 `err` 反映提交是否成功。

```go
_, err := machine.SubmitEvent(
    types.EventEnum.RUN,
    fsm.WithEventPriority(fsm.EventPriorityLow),
    fsm.WithEventTTL(5*time.Second),
)
```

**需要结果或取消**时，必须成对传入 `WithEventContext` 和 `WithEventNotify`。

```go
ctx, cancel := context.WithCancel(context.Background())
defer cancel()
notify := make(chan fsm.AsyncEventResult, 1)

receipt, err := machine.SubmitEvent(
    types.EventEnum.RUN,
    fsm.WithEventContext(ctx),
    fsm.WithEventNotify(notify),
)
if err != nil {
    return err
}

result := <-notify
fmt.Println(receipt.ID, result.Status, result.Error)
```

| 操作 | 行为 |
| --- | --- |
| 等待结果 | 最终状态为 `succeeded`、`failed`、`canceled` 或 `expired`。也可调用 `receipt.Wait(waitCtx)`，等待超时不会取消已提交事件 |
| 取消事件 | 调用 `cancel()` 可移除排队中的事件。运行中的 Handler 应监听 `machine.GetEventContext().Done()` 主动退出 |
| 限制排队时间 | `WithEventTTL` 指定相对时长，`WithEventExpiresAt` 指定绝对时间。两者以最后设置的为准，事件开始执行后不再受排队期限限制 |
| 关闭实例 | 在 Handler 外调用 `machine.Close()`，取消待执行事件并等待异步工作协程退出 |

通知通道由调用方持有，FSM 不会关闭。建议每次提交使用独立的缓冲通道，容量至少为 1，并保持通道可用直至通知送达。

<a id="generator"></a>

## 从 YAML 生成 Go 代码

每份 `.fsm` 文件使用一个 `FSM` 对象。旧版的 `FSMs` 列表需要拆分为多份文件。以下示例适用于模块 `example.com/project` 下的 `generated/door` 包。

```yaml
PackageDir: example.com/project/generated
Package: door
FSMEnginePackage: github.com/swkings
State: [Open, Close]
Event: [Lock, Unlock]
FSM:
  Name: Door
  Initial: Close
  Transition:
    - Close -> Unlock -> Open
    - Open -> Lock -> Close
```

`PackageDir` 要填写生成包父目录的 **Go 导入路径**，`-out` 指定对应的文件系统目录。`FSMEnginePackage` 是 FSM 模块的父路径，模板会追加 `/fsm`。[门锁模板](../gen/door.fsm)中的 `PackageDir: test` 是占位值，接入时按实际模块修改。

以下命令使用仓库已有的[角色定义](../examples/generated/player.fsm)重新生成代码。

```bash
go run gen/main.go \
  -fsm ./examples/generated/player.fsm \
  -tpl ./gen/template \
  -out ./examples/generated
```

| 参数 | 默认值及行为 |
| --- | --- |
| `-fsm` | 默认读取 `gen/door.fsm` |
| `-tpl` | 默认使用 [`gen/template`](../gen/template) |
| `-out` | 默认使用当前工作目录，生成器在其下创建 `Package` 子目录 |
| `-c` | **覆盖已有业务代码**，包括 `types/payload.go` 与各转移 Handler。默认保留这些文件 |

每次生成都会刷新工厂、枚举元数据和 `handlers/common.go`。状态和事件须使用可导出的 Go 标识符。生成器校验名称、初始状态、转移格式、未声明引用和重复规则。

例如，`Close -> Unlock -> Open` 通过 `types.StateEnum.Close`、`types.EventEnum.Unlock` 和 `types.StateEnum.Open` 表示。对应文件为 `handlers/s_Close_e_Unlock.go`，其中的 `_Before_s_Close_e_Unlock`、`_In_s_Close_e_Unlock`、`_After_s_Close_e_Unlock` 分别实现三个阶段。

<a id="server"></a>

## 统一服务与注册

[`server.Server`](../server/server.go) 负责注册 FSM，并按需开启 Store、可视化 HTTP 服务和 MCP。应用可在自身配置结构中声明 `FSM config.Config` 字段，加载方式见[示例入口](../examples/generated/main.go)。

```yaml
FSM:
  Store:
    JSONL:
      Directory: data/fsm
  Visualization:
    ServerAddress: 127.0.0.1:5005
    TraceLimit: 100
    PathPrefix: production
  MCP:
    Enabled: true
    ServerAddress: 127.0.0.1:5006
    Endpoint: /mcp
```

| 配置 | 启用条件 |
| --- | --- |
| `Store` | 设置驱动或提供 JSONL、MySQL、Redis 配置 |
| `Visualization` | `ServerAddress` 非空。每个实例默认保留最近 100 条 Trace |
| `MCP` | `Enabled: true` 或 `ServerAddress` 非空，可独立于 Web 页面启动 |

`config.Config{}` 只管理注册关系，不创建数据目录或监听端口。`server.NewServer(cfg)` 返回 `(*server.Server, error)`，同一进程后续调用复用首次成功创建的实例和配置，直到关闭。可通过 `s, ok := server.GlobalServer()` 查询当前实例。`server.MustNewServer(cfg)` 在初始化失败时触发 panic。

### 加入 go-zero ServiceGroup

```go
s := server.MustNewServer(appConfig.FSM)
machine := player.NewFSMPlayerAction(&types.Payload{Name: "示例角色", Health: 100})
defer machine.Close()
if err := s.RegisterWithKey("players/1001", machine); err != nil {
    return err
}

services := service.NewServiceGroup()
services.Add(s)
services.Start()
```

- **指定业务键**时使用上面的 `RegisterWithKey`。未启用 Store 会返回 `server.ErrStoreNotConfigured`。
- **使用自动键或无需存储**时，任选 `s.Register(machine)`、`machine.Register(s)` 或 `machine.Register()`。省略参数时使用全局 Server，`RegisterTo` 是 `Register` 的别名。`s.Register(first, second)` 支持批量注册。
- **管理运行周期**时，`s.Start()` 会阻塞至服务停止。其他协程可等待 `<-s.Started()`，再通过 `s.VisualizationURL()` 和 `s.MCPURL()` 读取访问地址。用 `s.Stop()` 或 `s.Shutdown(ctx)` 停止服务。
- **释放资源**时，`s.Unregister(machine.InstanceID)` 解除该实例的注册和存储绑定。Server 停止时解除所有注册并关闭共享 Store。业务代码仍负责关闭 FSM 实例。

> Web 服务没有内置鉴权，接口可浏览目录、连接远程地址和删除记录。MCP 查询也可读取 Payload。对外开放前，请在应用或反向代理上设置身份认证和访问控制，并限制服务可访问的网络与目录。

<a id="store"></a>

## 持久化与重启恢复

使用统一服务时，`Register` 默认按 `Category()`、FSM 名称、`DisplayName()` 拼接业务键，跳过空值。`Visualization.PathPrefix` 只影响显示目录。多个实例同名或显示名称可能变化时，用 `RegisterWithKey` 明确指定稳定、唯一的业务键。

### 单独绑定 Store

无需启动可视化或 MCP。先创建实例并注册转移规则，再绑定 Store。自行创建的 Store 由调用方关闭。

```go
backend, err := store.New(config.Store{
    JSONL: config.JSONL{Directory: "data/fsm", Filename: "players.jsonl"},
})
if err != nil {
    return err
}
defer backend.Close()

machine := player.NewFSMPlayerAction(&types.Payload{Name: "示例角色", Health: 100})
defer machine.Close()
if err := machine.BindStore(ctx, backend, "players/1001"); err != nil {
    return err
}
```

1. **首次绑定**时，找不到成功记录就写入初始检查点。
2. **处理事件**后，同步保存状态、Payload、转移定义和 Trace。执行失败的转移也会留下记录。排队时取消、过期或因实例忙被拒绝的事件不会走这条保存流程。
3. **重新绑定**时，按业务键读取最近一次成功记录，恢复实例和转移 ID、当前与上一状态、上一事件、描述和 Payload。名称不匹配或当前定义不认识已存状态时，分别返回 `fsm.ErrRestoreName` 或 `fsm.ErrRestoreState`。

`SetPayload`、`SetCurrentState` 等操作后，可调用 `machine.Save(ctx)` 显式保存检查点。`machine.UnbindStore()` 停止自动保存，保留后端连接。

> 状态提交先于存储写入。如果 `trace.TransitionResult` 为真但返回 `fsm.ErrPersistenceFailed` 包装的错误，内存中的状态已改变。先核对状态和业务副作用，再决定如何补存，避免重复执行事件。

### 选择后端

直接调用 `store.New(config.Store{})` 默认写入 `data/fsm/fsm.jsonl`。省略 `Driver` 时，先检查 MySQL 的 `DSN`，再检查 Redis 的 `Address`，其余情况使用 JSONL。

| 驱动 | 必要配置与默认值 |
| --- | --- |
| `jsonl` | `JSONL.Directory` 指定目录，`Filename` 指定写入文件。查询会读取目录下所有 `.jsonl` 文件 |
| `jsonl` + SSH | 配置远程目录、`JSONL.SSH.Address`、密码或私钥文件。通过 SFTP 访问，主机密钥默认用 `~/.ssh/known_hosts` 校验 |
| `mysql` | `MySQL.DSN` 为必填，默认表名为 `fsm_records`。初始化执行 `CREATE TABLE IF NOT EXISTS` |
| `redis` | `Redis.Address` 为必填，默认 DB 为 `0`，键前缀为 `fsm:store` |

```go
mysqlConfig := config.Store{
    Driver: config.StoreDriverMySQL,
    MySQL:  config.MySQL{DSN: os.Getenv("FSM_MYSQL_DSN"), Table: "fsm_records"},
}
redisConfig := config.Store{
    Driver: config.StoreDriverRedis,
    Redis:  config.Redis{Address: "redis:6379", DB: 0, KeyPrefix: "fsm:store"},
}
```

### 后端集成测试

[Store 测试](../store/store_test.go)默认尝试连接 `127.0.0.1:3306` 和 `127.0.0.1:6379`，不可用时跳过对应测试。显式设置 MySQL DSN 或 Redis 地址后，对应连接失败会导致测试失败。请使用测试库。

```bash
FSM_TEST_MYSQL_DSN='user:password@tcp(127.0.0.1:3306)/test?parseTime=true' \
FSM_TEST_REDIS_ADDRESS='127.0.0.1:6379' \
FSM_TEST_REDIS_PASSWORD='password' \
FSM_TEST_REDIS_DB='0' \
go test ./store -v
```

<a id="visualization"></a>

## 实时可视化

运行 `go run ./examples/generated`，打开 [Visualization](http://127.0.0.1:5005)。[默认配置](../examples/generated/config.yaml)下，每隔 3～5 秒触发一个合法事件。其他占用 5005 端口的示例需分开运行。

| 区域 | 操作 |
| --- | --- |
| 左侧目录 | 搜索或折叠实例。`PathPrefix` 与 Payload 的 `Category()` 按 `/` 拼接，例如 `production/orders/checkout` |
| 画布 | 拖动画布、缩放、复位或导出 PNG。悬停或聚焦节点可查看转移信息 |
| Active Event 与 Payload | 查看当前允许的事件及业务数据，可折叠面板和右侧栏 |
| 底部 Trace | 展开记录，比较转移前后的 Metadata，查看执行结果和耗时 |
| 顶栏 | 切换主题、调整全局透明度（默认 85%）或打开设置。浏览器记忆两侧栏的折叠状态 |

### 第三方状态机

内置 `*fsm.FSM[T]` 实现了 `visualization.IPushClient`。可视化服务在注册时读取静态 `Definition`，之后接收更新的 `RealtimeData` 和增量 Trace。注册后新增的转移规则需要重新注册才会反映在静态图中。

[可视化示例](../examples/server/main.go)单独使用 `visualization.NewServer(visualization.VisualizationConfig{...})` 创建全局可视化服务，再用 `visualization.RegisterClient(ctx, client)` 同时接入内置 FSM 和第三方 Worker。该示例监听 `0.0.0.0:5005`。使用[统一服务](#server)管理内置 FSM 时，直接调用 `machine.Register(s)` 即可。

| 接口 | 所需方法 |
| --- | --- |
| `visualization.IClient` | `VisualizationDefinition() Definition`、`VisualizationSnapshot(context.Context) (RealtimeData, error)`。默认每 5 秒拉取一次 |
| `visualization.IPushClient` | 在 `IClient` 基础上增加 `SubscribeVisualization(PublishFunc) func()`，默认主动推送 |
| `visualization.IRegistrationConfigProvider` | `VisualizationRegistrationConfig() RegistrationConfig`，可指定显示名称、目录、采集模式和拉取周期 |

表中省略了方法签名里的 `visualization.` 包前缀。取消注册上下文、调用 `registration.Unregister()` 或关闭服务均会移除订阅。

### HTTP 与前端开发

`visualization.Server.Handler()` 可挂载到已有 HTTP 服务。[路由实现](../visualization/http.go)提供以下接口。

| 接口 | 用途 |
| --- | --- |
| `GET /api/fsms`、`GET /api/fsms/{id}` | 获取全部实例或单个实例快照 |
| `POST /api/fsms`、`POST /api/push/{id}` | 远程 Push 客户端先注册静态定义，再推送实时数据 |
| `GET /api/events` | 订阅 SSE 变化通知，收到通知后重新查询快照 |

Go 通过 `go:embed` 内嵌 [React/Vite 前端](../visualization/frontend)的生产构建。开发时启动 Go 服务，在另一终端运行以下命令。Vite 默认将 `/api` 代理到 `http://127.0.0.1:5005`，可用 `FSM_API_TARGET` 修改。

```bash
npm --prefix visualization/frontend ci
npm --prefix visualization/frontend run dev
```

运行 `go generate ./visualization` 可重新安装前端依赖并生成生产构建。也可在安装依赖后运行 `npm --prefix visualization/frontend run build`。重新构建 Go 应用后，二进制文件才会包含新页面。

<a id="replay"></a>

## 历史回放

统一服务同时启用 Store 和可视化时，会自动将共享后端挂载为 `primary` 数据源。在 **Replay** 左栏选中实例，点击底部 Trace 跳转到对应记录，或点击「播放」按顺序查看当时的状态图和 Payload。播放只切换历史快照，不会重新执行业务 Handler。

- 在「设置 → 数据源发现」中，可挂载本地或 SSH 远程 JSONL 目录、MySQL、Redis。挂载数据源不会让业务 FSM 自动写入，写入方式见[持久化](#store)。
- 独立可视化服务可用 `RegisterReplayStore(id, name, backend)` 接入已有后端，调用方负责关闭后端。`UnregisterReplayStore(id)` 可以移除非主数据源。
- **删除记录会从实际后端删除该条记录**，可能影响后续重启恢复。移除数据源只解除挂载。

| HTTP 接口 | 用途 |
| --- | --- |
| `GET /api/replay/sources`、`POST /api/replay/sources` | 列出或添加数据源 |
| `DELETE /api/replay/sources/{id}` | 移除非主数据源 |
| `GET /api/replay/directories`、`POST /api/replay/ssh/directories` | 浏览服务所在机器或远程 SSH 目录 |
| `GET /api/replay/records` | 查询历史记录，可用 `fsmId` 按 **Store 业务键** 过滤，用 `limit` 限制条数 |
| `GET /api/replay/records/{id}`、`DELETE /api/replay/records/{id}` | 按记录 ID 读取或删除单条记录 |

记录相关接口通过查询参数 `source` 选择数据源，默认值为 `primary`。

<a id="discovery"></a>

## 聚合多个业务进程

运行 [`go run ./examples/discovery`](../examples/discovery/main.go)，可同时启动业务进程的可视化服务（5009）、HTTP 注册中心（5010）和独立聚合服务（5005）。

聚合服务在「设置 → 服务发现」中接受 HTTP 注册中心地址或单个业务进程的可视化服务根地址，例如 `http://127.0.0.1:5009`。也可在代码里注册发现源。

```go
aggregate := visualization.NewServerWithConfig(visualization.ServerConfig{
    Address:    "127.0.0.1:5005",
    TraceLimit: 100,
})
if err := aggregate.Start(); err != nil {
    return err
}
defer aggregate.Close(context.Background())

discovery, err := aggregate.RegisterClientServerDiscovery(
    ctx,
    &visualization.HTTPServiceDiscovery{
        Endpoint: "http://registry:8080/visualization-servers",
    },
    visualization.DiscoveryConfig{
        ID:              "production",
        PathPrefix:      "production",
        RefreshInterval: 30 * time.Second,
        PullInterval:    5 * time.Second,
    },
)
if err != nil {
    return err
}
defer discovery.Unregister()
<-ctx.Done()
```

注册中心返回各业务进程的可视化服务地址，每个来源使用不同的 `key`。

```json
{
  "services": [
    {"key": "order-1", "endpoint": "http://order-1:5005", "path": "orders"},
    {"key": "payment-1", "endpoint": "http://payment-1:5005", "path": "payments"}
  ]
}
```

1. 聚合服务定期请求每个来源的 `GET /api/targets`，同步新增、移除或地址变化的实例。来源键参与生成远程 ID，不同进程可复用本地 ID。
2. 注册时读取 `GET /api/clients/{id}/definition`，后续通过 `GET /api/clients/{id}/realtime` 拉取实时数据。
3. 实时采集失败时，保留静态图和上次快照，错误显示在 `collectionError` 中。

通过 `GET /api/discoveries` 和 `POST /api/discoveries` 查询或添加发现源，`POST /api/discoveries/{id}/refresh` 触发刷新，`DELETE /api/discoveries/{id}` 移除发现源及关联注册。要直接接入单个第三方远程状态机，可组合使用 `RegisterDiscovery` 与 `NewClientHandler`。

<a id="mcp"></a>

## MCP 只读查询

[`mcp` 包](../mcp/server.go)使用 Go SDK 提供无状态 Streamable HTTP 服务。启用后默认地址为 `http://127.0.0.1:5006/mcp`，可用 `s.MCPURL()` 获取实际地址。[协议测试](../server/server_test.go)覆盖 `2026-07-28` 版本的协商。

```yaml
FSM:
  MCP:
    Enabled: true
    ServerAddress: 127.0.0.1:5006
    Endpoint: /mcp
    Name: order-fsm
    Version: v1.0.0
    MaxRequestBodyBytes: 4194304
```

`GET /healthz` 用于健康检查，不能将 `Endpoint` 设置为该路径。以下三个工具均为只读、幂等，查询范围为当前注册的实例。

| 工具 | 输入示例 | 返回内容 |
| --- | --- | --- |
| `fsm_list` | `{"query":"player"}` | 按 ID、名称、显示名称、路径或当前状态模糊匹配，忽略大小写。传 `{}` 列出全部实例 |
| `fsm_get` | `{"id":"<实例 ID>"}` | 状态、Payload、状态图、可用转移和近期 Trace |
| `fsm_traces` | `{"id":"<实例 ID>","limit":10}` | 最近的 Trace，默认请求 50 条，最多请求 1000 条，实际受 `TraceLimit` 和已有记录数限制 |

将 `<实例 ID>` 替换为 `fsm_list` 返回的 `id`。持久化的历史数据可在 [Replay](#replay) 查询。

<a id="export"></a>

## 导出状态图

| 方法 | 输出 |
| --- | --- |
| `machine.DotString()` | 已转义的 Graphviz DOT 文本，当前状态使用红色边框 |
| `machine.VisualizeGraphviz("fsm.png")` | 直接调用本机 Graphviz 的 `dot` 输出 PNG，运行环境需要可执行的 `dot` |
| `machine.VisualizeForMermaidWithGraphType(fsm.FlowChart)` | Mermaid 流程图源码，高亮当前状态 |
| `machine.VisualizeForMermaidWithGraphType(fsm.StateDiagram)` | 带 Markdown 代码围栏的 `stateDiagram-v2` 状态图，起始箭头指向当前状态 |
| `machine.VisualizeMermaid("fsm.md")` | 将 Mermaid 状态图写入文件，已有文件会被覆盖 |

文件导出方法均返回 `error`。只需保存当前画布时，也可直接使用 Web 页面的 PNG 导出按钮。

<a id="packages"></a>

## 包与接口迁移

公共数据结构放在 [`ds`](../ds) 中。领域模型分别位于 [`store/ds`](../store/ds)、[`visualization/ds`](../visualization/ds)、[`mcp/ds`](../mcp/ds) 和 [`gen/ds`](../gen/ds)。日常接入可直接使用 `fsm.State`、`fsm.Event`、`store.Record` 和 `visualization.Snapshot` 等别名。

从旧版迁移时，请将类型约束与接口声明更新为使用 **`I` 前缀** 的名称，例如 `fsm.IPayload`、`store.IStore`、`server.IRegisterableFSM`、`visualization.IClient` 和 `visualization.IPushClient`。旧接口名没有兼容别名。
