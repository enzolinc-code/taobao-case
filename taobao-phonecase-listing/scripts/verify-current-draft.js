#!/usr/bin/env node
'use strict';

// 提交前只读核对当前发布页：标题、主图、SKU 色图、详情图和白底图都必须
// 对应当前商品本次上传的 O1CN 图片编号。

const fs = require('fs');
const path = require('path');
const {
  connect,
  findPublishPage,
  loadUploadManifest,
  getArg,
  ensureDir,
  writeJson,
  readErrorMarkers,
  detectRiskSignals,
} = require('./lib/browser');
const { loadAssets } = require('./load-listing-assets');
const { effectiveTitle } = require('./lib/fill-core');

function baseName(file) {
  return path.basename(file).replace(/\.[^.]+$/, '');
}

function expectedOids(files, manifest) {
  return files.map((file) => manifest.map.get(baseName(file)) || null);
}

function sameArray(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function missingFrom(expected, actual) {
  const got = new Set(actual.filter(Boolean));
  return expected.filter((oid) => oid && !got.has(oid));
}

async function main() {
  const itemArg = getArg('item');
  if (!itemArg) {
    console.error('用法: node verify-current-draft.js --item <item.json> [--out <目录>]');
    process.exit(2);
  }
  const itemPath = path.resolve(itemArg);
  const item = JSON.parse(fs.readFileSync(itemPath, 'utf8'));
  const itemDir = path.dirname(itemPath);
  const assetsDir = path.resolve(itemDir, item.assetsDir);
  const outRoot = path.resolve(getArg('out') || path.join(process.cwd(), '_listing-work'));
  const manifest = loadUploadManifest(outRoot);
  if (!manifest.map.size) throw new Error('没有可用上传清单: ' + manifest.file);

  const assets = loadAssets(assetsDir, {
    includeWhiteBgAsSku: Boolean(item.skuIncludesWhiteBg),
  });
  if (assets.issues.length) throw new Error('素材预检失败: ' + assets.issues.join('；'));

  const expected = {
    title: effectiveTitle(item, itemDir),
    main34: expectedOids(assets.main34, manifest),
    main: expectedOids(assets.main, manifest),
    detail: expectedOids(assets.detail, manifest),
    whiteBg: assets.whiteBg ? manifest.map.get(baseName(assets.whiteBg)) || null : null,
    sku: Object.values(assets.sku).map((file) => manifest.map.get(baseName(file)) || null),
  };

  const { context } = await connect();
  const page = findPublishPage(context);
  if (!page) throw new Error('没找到发布页');
  await page.bringToFront().catch(() => {});

  let duoDrawerUsed = false;
  if (item.skuIncludesWhiteBg) {
    let drawerOpen = await page.evaluate(() =>
      Boolean(document.querySelector('div.next-drawer.next-drawer-right'))
    ).catch(() => false);
    if (!drawerOpen) {
      const settings = page.locator('.sku-decouple-message button').first();
      if (await settings.count()) {
        await settings.click().catch(() => {});
        for (let i = 0; i < 12 && !drawerOpen; i++) {
          await new Promise((resolve) => setTimeout(resolve, 600));
          drawerOpen = await page.evaluate(() =>
            Boolean(document.querySelector('div.next-drawer.next-drawer-right'))
          ).catch(() => false);
        }
      }
    }
    duoDrawerUsed = drawerOpen;
    if (!drawerOpen) throw new Error('DUO SKU 抽屉没有打开，无法核对四色图片');
  }

  const actual = await page.evaluate(() => {
    const oid = (img) => {
      const match = (img.currentSrc || img.src || '').match(/(O1CN[A-Za-z0-9]+)/);
      return match ? match[1] : null;
    };
    const images = (selector) => [...document.querySelectorAll(selector)].map(oid).filter(Boolean);
    const titleInput = document.querySelector('.sell-component-tbtitle-input input');
    const skuPanel = document.querySelector('.sell-new-sku-table-content');
    const sku = [];
    if (skuPanel) {
      for (const cell of skuPanel.querySelectorAll('tbody tr td')) {
        const text = (cell.innerText || '').replace(/\s+/g, ' ').trim();
        if (!/软壳全包|大孔二合一/.test(text)) continue;
        const image = cell.querySelector('img');
        if (image) sku.push(oid(image));
      }
    }
    const drawerSku = [...document.querySelectorAll('div.next-drawer li.has-upload-img img')]
      .map(oid)
      .filter(Boolean);
    return {
      title: titleInput ? String(titleInput.value || '') : '',
      main34: images('#struct-threeToFourImages .drag-item img'),
      main: images('#struct-mainImagesGroup .drag-item img'),
      detail: images('#panel_edit img'),
      whiteBg: images('#struct-yinHeWhiteBgImage .drag-item img'),
      sku: sku.filter(Boolean),
      drawerSku,
    };
  });

  const problems = [];
  if (actual.title !== expected.title) {
    problems.push('标题不一致：页面 ' + actual.title + ' / 期望 ' + expected.title);
  }
  if (!sameArray(expected.main34, actual.main34)) {
    problems.push('3:4 主图编号或顺序不一致');
  }
  if (!sameArray(expected.main, actual.main)) {
    problems.push('1:1 主图编号或顺序不一致');
  }
  const detailMissing = missingFrom(expected.detail, actual.detail);
  if (detailMissing.length) problems.push('详情图缺少：' + detailMissing.join(','));
  const whiteMissing = missingFrom([expected.whiteBg], actual.whiteBg);
  if (whiteMissing.length) problems.push('白底图不是本次上传的图片');
  if (duoDrawerUsed) {
    if (!sameArray(expected.sku, actual.drawerSku)) {
      problems.push('DUO 四行 SKU 色图编号或顺序不一致');
    }
  } else {
    const skuMissing = missingFrom(expected.sku, actual.sku);
    if (skuMissing.length) problems.push('SKU 色图缺少：' + skuMissing.join(','));
  }

  const errors = await readErrorMarkers(page);
  const realErrors = errors.filter((itemText) => {
    const match = itemText.match(/错误\s*[(（]\s*(\d+)\s*[)）]/);
    return match && Number(match[1]) > 0;
  });
  if (realErrors.length) problems.push('页面错误标记：' + realErrors.join(' | '));
  const risk = await detectRiskSignals(page);
  if (risk.length) problems.push('风控信号：' + risk.map((itemRisk) => itemRisk.id).join(','));

  const outDir = path.join(outRoot, 'verify');
  ensureDir(outDir);
  const reportFile = path.join(outDir, path.basename(path.dirname(itemPath)) + '.json');
  const report = {
    generatedAt: new Date().toISOString(),
    item: itemPath,
    assetsDir,
    manifest: manifest.file,
    expected,
    actual,
    errors,
    risk,
    problems,
    ok: problems.length === 0,
  };
  writeJson(reportFile, report);
  console.log(JSON.stringify({
    ok: report.ok,
    report: reportFile,
    titleLength: Array.from(actual.title).length,
    main34: actual.main34.length,
    main: actual.main.length,
    detail: actual.detail.length,
    whiteBg: actual.whiteBg.length,
    sku: actual.sku.length,
    drawerSku: actual.drawerSku.length,
    duoDrawerUsed,
    errors,
    problems,
  }, null, 2));
  process.exit(report.ok ? 0 : 1);
}

main().catch((error) => {
  console.error('提交前核对失败: ' + error.message);
  process.exit(2);
});
