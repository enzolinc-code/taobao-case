---
name: taobao-phonecase-listing
description: 把自有工厂的手机壳商品半自动上架到淘宝卖家中心发布宝贝页：通过独立 CDP 浏览器接管已登录卖家中心，自动识别标准库或抖店导出图片命名，复制相似品、批量上传、替换主图/SKU/详情、填标题并核验结果，可单件跑也可按账本批量跑；也能只读导出参考商品页结构。适用于淘宝手机壳/手机配件类目的新商品发布与批量上新；不适用于选品分析、生意参谋数据采集、客服回复、订单发货。
---

# 淘宝手机壳批量上架

把一个商品文件夹变成发布页上"已填好、只差点提交"的状态；批量时串行跑、有账本、有刹车。

## 铁律

1. **默认不提交。** 单件要提交得显式加 `--submit`；批量提交还要再加 `--i-know`。
2. **只接管独立浏览器。** 通过 CDP 接管独立档案的 Chrome，默认端口 `9333`；不要重启、关闭或抢占用户日常浏览器。
3. **验证即停。** 滑块、短信、人脸、二次验证、"操作过于频繁"——立刻停下报告，不要重试硬闯。
4. **登录由真人完成。** 检测到登录页就停，不代填账号密码。
5. **首次类目必须人工核对。** 新类目的属性映射、SKU 轴、图片要求，第一次由真人看一遍再放开批量。
6. **品牌词必须带"适用于"。** 手机壳属于平台明文要求的叶子类目，预检不过不发车（见 references/compliance.md）。
7. **预算与限频。** 批量默认每日 10 个、任务间 20–60 秒随机停顿。这是保守起点不是平台限额，先小批量实测再逐档放宽。

## 工作流

### 0.（可选）读一个参考商品页

跟款或对照时，先在你已登录的 Chrome 里导出参考页结构：

```bash
node <skill>/scripts/read-reference-item.js --id <商品ID>
```

只读，不点任何按钮。产出全页截图 + `reference.json`（标题、价格线索、SKU 取值、属性行、图片地址）。
**参考的是类目、属性、SKU 结构这类事实信息**；标题和详情文案要自己写，照搬会被投诉并判重复铺货
（见 [references/compliance.md](references/compliance.md)）。

### 1. 准备机型清单和商品文件夹

**机型清单全店一份**，放在商品文件夹的上一级，`item.json` 引用它——新增或下架机型只改这一个文件，
避免几百个文件里机型写法不一致导致 SKU 行匹配不上。模板见 `assets/model-list.template.json`，
维护方式、筛选语法、自动生成商家编码见 [references/model-list.md](references/model-list.md)。

```text
项目根\
├── 机型清单.json          ← 全店共用
├── 商品-黑猫-001\
│   ├── item.json
│   └── images\
│       ├── main-01.jpg
│       └── color-black.jpg
└── 商品-星空-002\
    └── item.json
```

`item.json` 的字段说明和模板见 `assets/item.template.json`。SKU 三种写法：`axes` 里直接给数组、
引用机型清单（推荐），或给 `skus` 数组逐行指定价格库存。

### 2. 检查环境

```bash
node <skill>/scripts/check-env.js
```

确认独立 Chrome 带 `9333` 调试端口在跑、登录态还在。连不上时先运行：

```powershell
& 'D:\AutoTaobao\_工具\cdp-browser\start-independent-browser.ps1'
```

连接地址可用 `TAOBAO_CDP_ENDPOINT` 覆盖，例如
`http://127.0.0.1:9334`。默认档案：
`D:\AutoTaobao\_工具\cdp-browser\profiles\taobao-seller`。

### 3. 校准发布页（每个类目只做一次）

```bash
node <skill>/scripts/probe-publish-page.js --cat-id <手机壳类目ID>
```

输出控件清单、**SKU 区的销售属性容器和表格结构**、错误标记和截图。
按实测结果写 `selectors.json`（参考 `assets/selectors.template.json`）。
SKU 部分的校准细节见 [references/sku-table.md](references/sku-table.md)。

**不要凭猜测写选择器。** 填不准的字段先写 `"strategy": "manual"`。

### 4. 单件试跑

```bash
node <skill>/scripts/resolve-item.js --item 商品\某款\item.json
node <skill>/scripts/fill-listing.js --item 商品\某款\item.json
```

先干跑（不碰浏览器）确认机型、SKU 行数、编码和拦截项；没问题再打开发布页。
脚本会先做预检（标题合规、SKU 完整性），通过后才打开发布页填。**不点提交。**
报告里会列出成功项、失败项、页面错误标记和风控信号。

### 5. 人工核对并提交

逐项核对：类目、属性、SKU 行数与价格库存、图片顺序、品牌词写法。
批量上新建议把上架时间选**"放入仓库"**，建好再人工上架。
页面上出现"错误(N)"就把报错文字反馈回来，用于补 `selectors.json`。

### 6. 整条流水线：复制模板 → 换图 → 提交（当前在用的路径）

上面第 4、5 步走的是 `fill-listing.js`（按 Excel 填属性/SKU）。
**如果商品是"复制一条已有链接当模板，再换成自己的图和标题"，用下面这条更省事**——
从复制到提交一步到位，中途不需要人工。

```bash
# 单条
node <skill>/scripts/pipeline-new-listing.js \
  --item 商品-手机壳-00X/item.json \
  --copy-from <模板商品ID> \
  --upload --submit \
  --out _listing-work

# 批量（推荐，按顺序逐条跑，任何一条失败立即停止）
node <skill>/scripts/batch-new-listing.js 011 012 013
```

它依次做 9 件事：发布相似宝贝 → 本目录全部可用素材批量上传到图片空间「全部图片」→ 换标题 →
 主图 1:1 与 3:4（各一次多选）→ SKU 颜色图（普通 3 色 / DUO 4 色）→
 SKU 搜索主图（`更多批量` → `批量填充SKU搜索主图`，逐色写入并回读）→
 详情图（标准库 8 张；导出库全部详情图，至少 8 张）
→ 型号沿用模板
（`--set-model` 才按北京时间覆盖）→ 提交并关闭页面。
实测单条约 4.6 分钟，八条连续跑 38 分钟，平均 289 秒，波动 ±1.4%。

默认 1:1 主图也从本次上传清单精确多选，不调用页面裁剪接口。只有显式加
`--derive-main` 才走「从 3:4 裁剪」，因为该接口历史上会触发滑块。

**安全闸**：前面任何一步失败就不提交，避免把残缺链接发出去；批量时失败整批停止，
并提示从哪一条接着跑。

开始前必须确认：独立 Chrome 带 `--remote-debugging-port=9333` 在跑；
登录态在独立 profile 里，不会影响日常浏览器。`item.json` 里 `titleSuffix`
直接沿用已有配置，**不要手打**。

提交前建议再跑一次全槽位只读核对：

```bash
node <skill>/scripts/verify-current-draft.js --item <item.json> --out <工作目录>
```

它会按本次 `last-upload.json` 的 `O1CN` 编号核对标题、1:1、3:4、SKU 色图、
详情图和白底图；任何一项不一致都返回失败，不能继续提交。

模板商品 ID 和「发布相似宝贝」的关系、图片槽位的操作陷阱 → [references/image-upload-flow.md](references/image-upload-flow.md)

## 当前素材有两种命名，脚本会自动识别

| 用途 | 标准库 | 抖店导出库 |
|---|---|---|
| 1:1 主图 | `主图_1..5` | `800x800-1..5` |
| 3:4 主图 | `主图3比4_01..05` | `750x1000-1..5` |
| SKU 颜色图 | `SKU_1_...` 到 `SKU_3_...` | 普通导出库 `SKU2..4`；DUO 模板 `SKU1..4` |
| 白底图 | 复用 `SKU_1` | 默认 `SKU1` |
| 详情图 | `详情图_1..8` | `详情1..N`（至少 8，按实际全用） |
| 不上传 | `删除*` | `0删除*` |

`load-listing-assets.js` 会返回 `namingScheme`、`whiteBg` 和匹配后的颜色图。
两套命名不能混用；同一目录如果同时出现两套前缀，先整理再跑。

## 生产批处理首选入口

在项目根 `D:\AutoTaobao\taobao-case`：

```powershell
node bin\check.js
node bin\new.js 6
```

`bin\new.js` 会先压缩未处理素材、生成 `item.json`、清场，再交给
`batch-accumulate.js` 串行上架。单条最多时间消耗通常是平台图片上传与选图；
每次完成后查看 `_listing-work\pipelines\<编号>.json` 的分步耗时，不要凭感觉继续调慢等待。

### DUO 手机壳专用配置

DUO 折叠手机壳必须使用 `config/duo.json` 配置档，不要沿用普通手机壳模板：

- 发布相似宝贝 ID：`1095093943437`
- 标题后缀：`适用于苹果duo折叠手机壳磁吸新款原创iphone duo肤感磨砂玻璃保护壳可爱巨好看手机外壳`
- 默认最终标题：`<素材目录名>` + 上述固定后缀。
- 用户明确给出完整标题时，`item.json` 的 `title` 字段优先于目录名拼接；
  只有用户明确要求时才使用该例外，不得自行删改目录名前缀。
- 模板实测为 4 个颜色：`SKU1..4` 按顺序对应 4 个颜色，`SKU1` 同时作为白底图。
- SKU 色图在设置抽屉中逐行右键缩略图 →“替换”→选本次对应图片；
  四行全部替换后点“确认创建”。
- 表格首列 `SKU搜索主图` 是另一个入口：悬停 `更多批量` → `批量填充SKU搜索主图`，
  逐行选中颜色，再从素材中心点击本次对应图片，点弹窗 `确定`。
- 提交前必须同时核对抽屉四色图和表格首列四张搜索主图；任一列仍是模板旧图都不得提交。

```powershell
node bin\check.js --profile duo
node bin\new.js 6 --profile duo
```

`bin\new.js` 会把 `config/duo.json` 的 `copyFromItemId` 传给批处理；
不要手工切换成普通手机壳模板。是否重发已存在商品仍按标题/ID 判重后再决定。

### 7. 另一种批量：按 Excel 表填属性（老路径）

```bash
node <skill>/scripts/resolve-item.js --scan 商品
node <skill>/scripts/batch-publish.js --items 商品\款A,商品\款B
node <skill>/scripts/batch-publish.js --batch 商品\batch.json --per-day 20
```

这条走 `fill-listing.js`，适合"属性/SKU 从 Excel 来"的场景，**不带图片上传和提交**。
别和上面第 6 节混用。

- 批量前先 `--scan` 干跑一遍：能在开浏览器之前发现清单路径、分组名、SKU 行数、编码的问题；
- 自动跳过账本里已完成的商品（`--force` 可重跑）；
- 命中风控或登录失效 → 整批中止，剩余标记 `not-started`；
- 连续 3 个失败 → 停止，提示先修配置；
- 账本在 `_listing-work/ledger.jsonl`，本批小结在 `_listing-work/batch-*/batch-summary.json`。

### 8. 记录

把商品 ID、上架时间、失败项写回商品文件夹，避免同一件重复跑。

## 参考资料

- 手机壳发布字段、标题红线、图片与重复铺货 → [references/publish-fields.md](references/publish-fields.md)
- 图片上传的七步流程与弹窗状态陷阱 → [references/image-upload-flow.md](references/image-upload-flow.md)
- 机型清单怎么维护、怎么按商品筛选 → [references/model-list.md](references/model-list.md)
- SKU 表怎么校准和填 → [references/sku-table.md](references/sku-table.md)
- 合规边界、人机分工、批量预算 → [references/compliance.md](references/compliance.md)
- 填不进去怎么查 → [references/troubleshooting.md](references/troubleshooting.md)

改版或字段对不上时，先重跑 probe 重新校准，再考虑改脚本——**优先改配置**。
