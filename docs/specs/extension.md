---
id: extension
stage: usable
owns: [extension/**, scripts/build_extension.js, tests/extension.test.js]
depends_on: [exploration, delivery]
sources: [SRC-003]
---
# 浏览器地图叠加扩展（Chrome MV3）

定位：把铁路可达圈引擎作为可挂载的交通等时图层叠加到专业地图网站（首版专精 Windy.com，同时支持通用 Leaflet / Mapbox GL / MapLibre GL 地图），免登录、免审核、离线可用，可在任意 Chrome 浏览器以“加载已解压扩展”直接使用。扩展版聚焦铁路可达性与行程决策，不重复内置天气图层。

```mermaid
flowchart LR
  subgraph Page["宿主地图页（Windy / 通用地图）"]
    PB["page-bridge.js (MAIN world)<br/>地图实例探测 + 双模投影校准 + Windy 时间轴"]
    CS["content.js (ISOLATED world)<br/>透明 Canvas 叠加 + Shadow DOM 迷你胶囊"]
    PB <-->|CustomEvent| CS
  end

  subgraph Ext["Chrome 扩展上下文"]
    BG["background.js (Service Worker)<br/>Side Panel 行为与按需注入"]
    SP["sidepanel.html / sidepanel.js<br/>查询表单 + 多圈交集 + 车次详情 + 快照缓存"]
    WK["engine-worker.js + engine.js<br/>浏览器 Worker 离线计算"]
    SP <--> WK
    SP <-->|chrome.tabs / runtime| CS
    BG -.-> SP
  end

  PB -.->|投影/时间轴不可用| FB["保留控制面板与列表，提示未检测到地图实例"]
  SP -.->|在线更新失败| OFF["自动沿用 IndexedDB 或扩展内置 net.json"]
```

## 接口与禁止耦合

- **唯一源码复用**：扩展不手改核心算法与路网数据；`scripts/build_extension.js` 从唯一出处同步 `lib/engine.js`、`public/journey-stats.js`、`public/places.js`、`public/engine-worker.js`、`public/data/net.json` 与 `public/data/manifest.json` 到构建输出 `dist/extension/`。
- **地图适配隔离**：`page-bridge.js` 只负责在宿主 `MAIN` world 探测地图实例、输出投影校准参数（或 3D/倾斜下的批量像素投影）和 Windy 时间轴时间戳，不读取业务状态，不操作扩展存储。
- **透传优先**：覆盖层 `<canvas>` 始终保持 `pointer-events: none`，不阻断宿主地图拖拽、缩放和默认点位点击；仅在「选点模式」激活（或按住 `Alt` 键）且单击命中车站容差范围内时拦截并回传给 Side Panel。
- **样式零污染**：页面内悬浮迷你胶囊与车站气泡全部渲染在独立 Shadow DOM 内，不向宿主地图注入全局 CSS。

## 唯一状态与不变量

- 查询条件与保存地点持久化在 `chrome.storage.local`，遵循跨快照按稳定站名（`Places.encode/resolve`）保存，不持久化车站数组下标。
- 坐标系默认为 `net.json` 原生 WGS-84（Windy、OSM、Mapbox/MapLibre 零偏移）；高德等 GCJ-02 适配器按需通过 `geo-math.js` 转换。
- 时刻表缓存优先读取 `IndexedDB` 中经校验的新版快照，缺失或损坏时自动回退扩展内置 `data/net.json`；默认每 24 小时后台静默检查更新源（支持用户配置自定义优先镜像源，如 Cloudflare Pages 静态目录），提供顶栏提示手动更新与「发现新版自动更新」双模式，离线或无代理时静默保底。
- 遵循北京时间（`Asia/Shanghai`）、按星期几周期掩码（`dow`，区分工作日与周末高峰线，老快照缺省兼容每日全开）与 14 天查询窗；当 Windy 预报时间轴超出 14 天范围时保持当前查询日期并给出明确提示。

## 入口与验证

```bash
npm run build:extension        # 装配 dist/extension/（可直接加载到 Chrome）
npm run build:extension:zip    # 同步生成可跨机拷贝的 dist/railway-map-extension.zip
npm run test:extension         # 校验投影数学、渲染命中、查询视图模型与扩展产物完整性
```

安装方式：在任意主机的 Chrome 打开 `chrome://extensions`，开启右上角「开发者模式」，点击「加载已解压的扩展程序」，选择 `dist/extension/` 即可。
