#!/usr/bin/env node
'use strict';

// 一条命令跑完整条自动化上架链路（把已分别验证过的脚本串起来）：
//   1. 打开「发布相似品」复制页（可选，--copy-from <源商品ID>）
//   2. 素材批量上传到「全部图片」（可选，--upload）
//   3. 换标题
//   4. 主图 1:1 + 3:4（一次多选填满）
//   5. SKU 颜色图（抽屉里启用颜色图模式 → 一次多选）
//   5a. SKU 搜索主图（逐色写入表格首列并回读）
//   6. 详情图（一次多选）
//   7. 型号（北京时间 YYYY+M+D+HH+MM）
//   8. 提交并关闭页面（可选，--submit；提交前会先打状态快照，成功后自动关标签页）
//
// 不做的：批量上传（用 bulk-upload-assets.js 单独跑一次）、SKU 颜色图（人工）、提交（人工）。
//
// 用法: node pipeline-new-listing.js --item <item.json> [--copy-from 1083698755183]
//   [--upload]  上传素材   [--submit]  填完并提交后关闭页面
//   [--derive-main]  改用页面裁剪生成 1:1（默认不使用，可能触发滑块）

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { connect, getArg, waitUntil } = require('./lib/browser');

const HERE = __dirname;

function runStep(label, script, args) {
  console.log('');
  console.log('══════ ' + label);
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(HERE, script), ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const output = ((result.stdout || '') + (result.stderr || '')).trim();
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(output);
  const ok = result.status === 0;
  console.log('────── ' + (ok ? '✅ 完成' : '❌ 失败') + '（' + seconds + ' 秒）');
  return { label, ok, seconds, output };
}

async function openCopyPage(sourceId) {
  const url =
    'https://item.upload.taobao.com/sell/v2/publish.htm?copyItem=true&itemId=' +
    encodeURIComponent(sourceId) +
    '&fromAIPublish=true';
  const { context } = await connect();

  // 【2026-09-28 改】以前这里一律新开标签页，导致"上传步骤用的那张发布页"和"这张复制页"
  // 同时挂在桌面上——看起来就像"发布一个宝贝打开 2 次发布页"。
  // 现在优先**复用已有的发布页**（把空白/上一轮的发布页直接导航到 copyItem 地址），
  // 全程只留一张发布页；只有桌面上确实没有发布页时才新开。
  const publishPages = context.pages().filter((p) => p.url().includes('publish.htm'));
  const reusable = publishPages.filter((p) => !p.url().includes('copyItem=true')).pop();
  let page;
  if (reusable) {
    console.log('复用已打开的发布页（不新开标签）：' + reusable.url().slice(0, 80));
    page = reusable;
  } else {
    const leftovers = publishPages;
    if (leftovers.length) {
      console.log('⚠️ 桌面上已有 ' + leftovers.length + ' 张旧发布页（上一轮的草稿）。');
      console.log('   要清掉旧草稿可先跑 _listing-work/restart-pipeline.js。');
    }
    page = await context.newPage();
  }
  // 兜底指定：万一"最新"判断不可靠，子步骤会按这个 URL 片段挑页（认最后一张匹配的，也就是刚开的这张）。
  process.env.TAOBAO_TARGET_PAGE_HINT = 'copyItem=true&itemId=' + encodeURIComponent(sourceId);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const ready = await waitUntil(
    () => page.evaluate(() => Boolean(
      document.querySelector('#base-card') &&
      document.querySelector('#sale-card') &&
      document.querySelector('input[placeholder*="最多允许输入"]')
    )).catch(() => false),
    { timeoutMs: 30000, intervalMs: 300, minMs: 500 }
  );
  if (!ready.ok) console.log('⚠️ 复制页 30 秒内未完全就绪，仍继续按元素等待。');
  await page.bringToFront().catch(() => {});
  return page;
}

async function main() {
  const pipelineStartedAt = new Date();
  const itemArg = getArg('item');
  if (!itemArg) {
    console.error('用法: node pipeline-new-listing.js --item <item.json> [--copy-from <源商品ID>]');
    process.exit(1);
  }
  const itemPath = path.resolve(itemArg);
  const item = require(itemPath);
  const dir = path.resolve(path.dirname(itemPath), item.assetsDir);
  const outRoot = path.resolve(getArg('out') || path.join(process.cwd(), '_listing-work'));
  process.env.TAOBAO_LISTING_OUT = outRoot;
  const profileDir = path.join(outRoot, 'pipelines');
  const profileFile = path.join(profileDir, path.basename(path.dirname(itemPath)) + '.json');
  const useDeriveMain = process.argv.includes('--derive-main');
  const useUpload1x1 = !useDeriveMain;

  console.log('商品配置: ' + itemPath);
  console.log('图片目录: ' + dir);

  const steps = [];
  let copyPage = null;

  const copyFrom = getArg('copy-from');
  if (copyFrom) {
    console.log('');
    console.log('══════ 1. 发布相似品复制（源商品 ' + copyFrom + '）');
    copyPage = await openCopyPage(copyFrom);
    console.log('已打开: ' + copyPage.url().slice(0, 100));
    console.log('────── ✅ 完成');
    steps.push({ label: '复制页', ok: true, seconds: 0 });
  }

  if (process.argv.includes('--upload')) {
    // --keep-picker-open：上传完成后**不关素材中心**，交给下一步直接选 3:4 主图，
    // 省掉"关弹窗 → 下一步再开弹窗"的一来一回（约 5 秒）。
    // ⚠️ --early-done-after 默认 0（等全部传完）—— 这是踩过坑之后的决定，别改回去：
    //
    // 曾经默认 6（只等 6 个回执就去选图，剩下的在后台继续传）。结果 **062/063/064 三条链接
    // 的第 5 张主图全错**：素材库里有大量**同名**的 主图3比4_05.jpg（来自之前的设计），
    // 我们新传的那张还没传完，按名字匹配时命中了别人的旧文件。
    // 根因不是"关面板会取消上传"，而是**同名文件 + 提前选图**。
    //
    // 所以必须等 16 个回执全到齐再选图（此时新文件已在列表最前，按名字选中它）。
    // 个别场景想省几秒可手动调大/调小，但**不要在有同名文件的素材库里用**。
    // 默认走"上传 1:1 主图 + 手选"，**不调用**页面裁剪接口
    // （imageCutUtil/autoCutImages —— 2026-09-23 触发平台风控的就是它）。
    // 只有显式加 --derive-main 才改走裁剪生成；--upload-1x1 保留为兼容旧命令。
    const upArgs = ['--dir', dir, '--keep-picker-open'];
    if (useUpload1x1) upArgs.push('--with-1x1');
    const earlyIdx = process.argv.indexOf('--early-done-after');
    const early = earlyIdx > -1 && process.argv[earlyIdx + 1] != null ? process.argv[earlyIdx + 1] : '0';
    upArgs.push('--early-done-after', early);
    const uploadStep = runStep('2. 素材批量上传到「全部图片」', 'bulk-upload-assets.js', upArgs);
    steps.push(uploadStep);
    // 【安全闸】上传这一步没成功就立刻停整条流程。
    // 原因：往下的每一步（主图/SKU 图/详情图/白底图）都是"按文件名去素材库里挑"，
    // 而素材库里有大量同名文件。上传没成功时挑到的会是别人更早的同名旧图 ——
    // 2026-09-22（062–064 第 5 张主图）和 2026-09-23（104/105）两次事故都是这么造成的。
    // 宁可停下来，也不要带着错图往下走。
    if (!uploadStep.ok) {
      console.log('');
      console.log('══════ 已中止流程（不继续填图）');
      console.log('  素材上传没有成功，失败原因见上一步的输出。');
      console.log('  继续往下会按文件名挑图，上传失败时会挑到别人的同名旧图。');
      console.log('  处理方式：先让上传恢复正常（例如在受控浏览器里过一次人机验证），再用同一条命令重跑。');
      // 顺手把这一步开出来的草稿页关掉：留着它，下一轮"第一张发布页"就可能是它，
      // 上传/填图会挂到这张空草稿上（2026-09-23 加的这条护栏）。
      if (copyPage) await copyPage.close().catch(() => {});
      process.exit(2);
    }
    // 【按条归档上传清单】last-upload.json 每跑一条就被覆盖，事后再想独立核对就没依据了
    //（2026-09-24 踩过：当天想复核某条，清单已经被后面的探针覆盖，核对脚本只能报红）。
    // 归档成 manifests/<配置目录名>.json，配合 verify-slots.js 可以随时逐张复核。
    try {
      const manifestDir = path.join(outRoot, 'manifests');
      fs.mkdirSync(manifestDir, { recursive: true });
      fs.copyFileSync(
        path.join(outRoot, 'last-upload.json'),
        path.join(manifestDir, path.basename(path.dirname(itemPath)) + '.json')
      );
      console.log('已归档本次上传清单: ' + path.join('manifests', path.basename(path.dirname(itemPath)) + '.json'));
    } catch (e) {
      console.log('⚠️ 上传清单归档失败（不影响上架）: ' + e.message);
    }
  }
  // 顺序说明：素材刚传完就紧接着做主图 —— 此时素材中心是热的、弹窗状态最干净，
  // 主图又是最不能出错的一项，先做完再处理标题等次要字段。
  // 标题放在主图之后，避免打字/失焦把素材中心的目录状态搅乱。
  //
  // 默认把 1:1 和 3:4 都从本次上传清单里精确选入，避开会触发风控的页面裁剪接口。
  // 只有显式 --derive-main 才改走裁剪生成。
  const useUpload1x1ForMain = useUpload1x1;
  steps.push(
    useUpload1x1ForMain
      ? runStep('3. 主图（1:1 + 3:4，各自上传手选；不走裁剪接口）', 'fill-main-images.js', ['--dir', dir, '--group', 'both'])
      : runStep('3. 主图（填 3:4，再由 3:4 裁出 1:1）', 'fill-main-images.js', ['--dir', dir, '--group', 'main34', '--derive-main'])
  );
  steps.push(runStep('4. 换标题', 'set-listing-title.js', ['--item', itemPath]));
  const skuArgs = ['--dir', dir];
  if (item.skuIncludesWhiteBg) skuArgs.push('--include-white-sku');
  if (item.skipSkuColorImages) {
    console.log('5. SKU 颜色图：按商品配置跳过（普通款正常流程不填充 SKU 图）');
  } else {
    let skuColorStep = runStep('5. SKU 颜色图（一次多选）', 'fill-sku-color-images.js', skuArgs);
    if (!skuColorStep.ok) {
      console.log('');
      console.log('SKU 颜色图首次未完成（常见为素材中心未打开），自动重试一次。');
      skuColorStep = runStep('5r. SKU 颜色图（失败重试）', 'fill-sku-color-images.js', skuArgs);
    }
    steps.push(skuColorStep);
  }
  // 普通款原流程只替换 SKU 设置抽屉里的颜色图，不额外批量填充表格
  // SKU 搜索主图。该额外步骤仅用于 DUO 四色模板（skuIncludesWhiteBg），
  // 或在明确加 --fill-sku-search-images 时执行。
  const fillSkuSearchImages =
    process.argv.includes('--fill-sku-search-images') ||
    item.fillSkuSearchImages === true ||
    (item.skuIncludesWhiteBg && item.fillSkuSearchImages !== false);
  if (fillSkuSearchImages) {
    steps.push(runStep('5a. SKU 搜索主图（DUO/显式启用）', 'fill-sku-search-images.js', skuArgs));
  } else {
    console.log('5a. SKU 搜索主图：普通款默认跳过（原上架流程无此步骤）');
  }
  // 兼容其他弹窗收尾。
  steps.push(runStep('5b. 关闭遗留弹窗', 'dismiss-dialogs.js', []));
  steps.push(runStep('6. 详情图（一次多选）', 'fill-detail-images.js', ['--dir', dir]));
  // 白底图：默认用目录里的 SKU_1（800x800 正视图纯白底），结果可控。
  // 页面的「从主图生成」实测挑的是第 5 张斜拍图、且无法指定源图，所以不采用；要试加 --generate。
  steps.push(runStep('7. 白底图（放 SKU_1）', 'fill-white-bg-image.js', ['--dir', dir]));
  // 型号：模板商品里已经写死固定值，复制时会一起带过来
  //（实测：复制页的「改前」就是模板里的值），所以默认不再用北京时间覆盖它。
  // 需要恢复旧行为时加 --set-model。
  if (process.argv.includes('--set-model')) {
    steps.push(runStep('8. 型号（北京时间，可选）', 'set-model-number.js', []));
  }

  if (process.argv.includes('--submit')) {
    // 【安全闸】前面任何一步失败就不提交。
    // 不堵住的话，会带着 --submit 把一个残缺的链接提交上去。
    const failed = steps.filter((s) => !s.ok);
    if (failed.length) {
      console.log('');
      console.log('══════ 已跳过提交');
      console.log('  前面有 ' + failed.length + ' 步失败：' + failed.map((s) => s.label).join('、'));
      console.log('  修好这些步骤后再加 --submit 重跑，不要硬提交。');
      steps.push({ label: '提交（已跳过）', ok: false, seconds: 0 });
    } else {
      steps.push(runStep('8. 提交并关闭页面', 'submit-listing.js', []));
    }
  }

  console.log('');
  console.log('══════ 汇总');
  let total = 0;
  for (const s of steps) {
    total += s.seconds;
    console.log('  ' + (s.ok ? '✅' : '❌') + ' ' + s.label + '  ' + s.seconds + ' 秒');
  }
  console.log('  合计 ' + total + ' 秒');
  console.log('');
  const allOk = steps.every((step) => step.ok);
  console.log(
    allOk
      ? (process.argv.includes('--submit') ? '已完成全流程（含提交）。' : '还差最后一步：加 --submit 跑提交（或手动点）。')
      : '流程未完成：前面有失败步骤，未提交商品。'
  );
  fs.mkdirSync(profileDir, { recursive: true });
  const elapsedSeconds = Math.round((Date.now() - pipelineStartedAt.getTime()) / 1000);
  fs.writeFileSync(
    profileFile,
    JSON.stringify({
      item: itemPath,
      assetsDir: dir,
      startedAt: pipelineStartedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      endpoint: process.env.TAOBAO_CDP_ENDPOINT || 'http://127.0.0.1:9333',
      totalSeconds: elapsedSeconds,
      stepSecondsTotal: total,
      ok: allOk,
      steps,
    }, null, 2) + '\n',
    'utf8'
  );
  console.log('  性能报告: ' + profileFile);
  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  console.error('流程失败: ' + err.message);
  process.exit(1);
});
