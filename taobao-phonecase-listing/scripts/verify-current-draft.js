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
const { inferColorIndexes } = require('./lib/sku-search');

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

// 白底图可能被平台实时处理成新的 O1CN（尺寸/编码变化，画面不变）。
// 编号对不上时再做一次浏览器内缩略图像素比对，避免把正常处理误判为换图。
async function compareImageContent(page, localFile, remoteSrc) {
  if (!localFile || !remoteSrc) return { ok: false, reason: '缺少本地图或页面图地址' };
  const ext = path.extname(localFile).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const localData = 'data:' + mime + ';base64,' + fs.readFileSync(localFile).toString('base64');
  return page
    .evaluate(
      async ({ local, remote }) => {
        const load = async (url) => {
          const response = await fetch(url);
          if (!response.ok) throw new Error('HTTP ' + response.status);
          return createImageBitmap(await response.blob());
        };
        const [left, right] = await Promise.all([load(local), load(remote)]);
        const size = 96;
        const canvas = (image) => {
          const item = document.createElement('canvas');
          item.width = size;
          item.height = size;
          const context = item.getContext('2d', { willReadFrequently: true });
          context.imageSmoothingEnabled = true;
          context.imageSmoothingQuality = 'high';
          context.drawImage(image, 0, 0, size, size);
          return context.getImageData(0, 0, size, size);
        };
        const leftPixels = canvas(left);
        const rightPixels = canvas(right);
        let total = 0;
        let changed = 0;
        for (let index = 0; index < leftPixels.data.length; index += 4) {
          const delta =
            Math.abs(leftPixels.data[index] - rightPixels.data[index]) +
            Math.abs(leftPixels.data[index + 1] - rightPixels.data[index + 1]) +
            Math.abs(leftPixels.data[index + 2] - rightPixels.data[index + 2]);
          total += delta;
          if (delta / 3 > 24) changed += 1;
        }
        left.close();
        right.close();
        const pixels = size * size;
        return {
          left: { width: left.width, height: left.height },
          right: { width: right.width, height: right.height },
          mae: total / (pixels * 3 * 255),
          changedRatio: changed / pixels,
        };
      },
      { local: localData, remote: remoteSrc }
    )
    .catch((error) => ({ ok: false, reason: error.message }));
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
    skuSearch: Object.values(assets.sku).map((file) => manifest.map.get(baseName(file)) || null),
    skuColor: Object.values(assets.sku).map((file) => manifest.map.get(baseName(file)) || null),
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
      if (!img) return null;
      const match = (img.currentSrc || img.src || '').match(/(O1CN[A-Za-z0-9]+)/);
      return match ? match[1] : null;
    };
    const images = (selector) => [...document.querySelectorAll(selector)].map(oid).filter(Boolean);
    const titleInput = document.querySelector('.sell-component-tbtitle-input input');
    const whiteBgImage = document.querySelector('#struct-yinHeWhiteBgImage .drag-item img');
    const skuRows = [...document.querySelectorAll('td[id$="-skuPicture"]')].sort((left, right) => {
        const leftIndex = Number((left.id.match(/^(\d+)/) || [])[1]);
        const rightIndex = Number((right.id.match(/^(\d+)/) || [])[1]);
        return leftIndex - rightIndex;
      });
    const skuRowDetails = skuRows.map((cell) => ({
      text: String((cell.closest('tr') && cell.closest('tr').innerText) || '').replace(/\s+/g, ' ').trim(),
      oid: oid(cell.querySelector('img')),
    }));
    const skuSearch = skuRowDetails.map((row) => row.oid);
    const colorImages = {};
    document.querySelectorAll('.sell-new-sku-table-content tbody tr td').forEach((cell) => {
      const text = String(cell.innerText || '').replace(/\s+/g, ' ').trim();
      if (!/【?软壳全包|大孔二合一/.test(text)) return;
      const image = cell.querySelector('img');
      if (!image) return;
      colorImages[text.slice(0, 24)] = oid(image);
    });
    const tableColor = [...new Set(Object.values(colorImages).filter(Boolean))];
    const drawerSku = [...document.querySelectorAll('div.next-drawer li.has-upload-img img')]
      .map(oid)
      .filter(Boolean);
    return {
      title: titleInput ? String(titleInput.value || '') : '',
      main34: images('#struct-threeToFourImages .drag-item img'),
      main: images('#struct-mainImagesGroup .drag-item img'),
      detail: images('#panel_edit img'),
      whiteBg: images('#struct-yinHeWhiteBgImage .drag-item img'),
      whiteBgSrc: whiteBgImage ? whiteBgImage.currentSrc || whiteBgImage.src : null,
      skuSearch,
      skuRowTexts: skuRowDetails.map((row) => row.text),
      tableColor,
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
  let whiteBgContentCheck = null;
  const whiteMissing = missingFrom([expected.whiteBg], actual.whiteBg);
  if (whiteMissing.length) {
    whiteBgContentCheck = await compareImageContent(page, assets.whiteBg, actual.whiteBgSrc);
    if (
      !whiteBgContentCheck ||
      whiteBgContentCheck.reason ||
      whiteBgContentCheck.mae > 0.02 ||
      whiteBgContentCheck.changedRatio > 0.08
    ) {
      problems.push('白底图不是本次上传的图片，且画面比对未通过');
    }
  }
  const skuBaseNames = Object.values(assets.sku).map(baseName);
  let expectedSkuSearch = expected.skuSearch;
  if (!actual.skuSearch.length) {
    problems.push('SKU搜索主图没有任何图片');
  } else if (actual.skuSearch.length !== expected.skuSearch.length) {
    const colorIndexes = inferColorIndexes(actual.skuRowTexts, skuBaseNames);
    expectedSkuSearch = colorIndexes.map((colorIndex) => expected.skuSearch[colorIndex]);
  }
  if (!sameArray(expectedSkuSearch, actual.skuSearch)) {
    problems.push('SKU搜索主图编号或顺序不一致');
  }
  if (duoDrawerUsed) {
    if (!sameArray(expected.skuColor, actual.drawerSku)) {
      problems.push('DUO 四行 SKU 色图编号或顺序不一致');
    }
  } else {
    const skuMissing = missingFrom(expected.skuColor, actual.tableColor);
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
    expectedSkuSearch,
    actual,
    errors,
    risk,
    whiteBgContentCheck,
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
    skuSearch: actual.skuSearch.length,
    tableColor: actual.tableColor.length,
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
