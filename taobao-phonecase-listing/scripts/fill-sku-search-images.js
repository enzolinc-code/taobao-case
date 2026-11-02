#!/usr/bin/env node
'use strict';

// 填充表格首列「SKU搜索主图」。
//
// 平台入口不是 SKU 设置抽屉，而是销售规格工具栏：
//   「更多批量」悬停 → 「批量填充SKU搜索主图」
// 弹窗打开后，右侧逐行选中 SKU，再从左侧素材中心点击本次上传的图片。
// 图片必须按本次上传清单里的 O1CN 编号精确点击，不能按同名文件猜。

const path = require('path');
const {
  connect,
  sleep,
  waitUntil,
  waitForPickerContent,
  switchToAllImages,
  searchPickerByName,
  screenshot,
  ensureDir,
  getArg,
  findPublishPage,
  detectRiskSignals,
  loadUploadManifest,
} = require('./lib/browser');
const { loadAssets } = require('./load-listing-assets');

const DIALOG = '.batch-fill-sku-image-dialog';
const PICKER = 'sucai-selector-ng';

function imageOid(image) {
  const match = String((image && (image.currentSrc || image.src)) || '').match(/(O1CN[A-Za-z0-9]+)/);
  return match ? match[1] : null;
}

async function dialogOpen(page) {
  return page
    .evaluate(
      (selector) => {
        const dialog = document.querySelector(selector);
        return Boolean(dialog && dialog.getBoundingClientRect().width > 100);
      },
      DIALOG
    )
    .catch(() => false);
}

async function openDialog(page) {
  if (await dialogOpen(page)) return { ok: true, alreadyOpen: true };

  const more = page.locator('button,.next-btn').filter({ hasText: /^更多批量$/ }).first();
  if (!(await more.count())) return { ok: false, reason: '没有找到「更多批量」' };
  await more.hover();

  const menuItem = page
    .locator('.next-menu-item')
    .filter({ hasText: /^批量填充SKU搜索主图$/ })
    .last();
  const appeared = await waitUntil(
    async () => (await menuItem.count()) && (await menuItem.isVisible().catch(() => false)),
    { timeoutMs: 8000, intervalMs: 250 }
  );
  if (!appeared.ok) return { ok: false, reason: '悬停「更多批量」后没有出现搜索主图入口' };

  await menuItem.click();
  const opened = await waitUntil(() => dialogOpen(page), {
    timeoutMs: 12000,
    intervalMs: 300,
    minMs: 400,
  });
  return opened.ok ? { ok: true, alreadyOpen: false } : { ok: false, reason: 'SKU搜索主图弹窗没有打开' };
}

async function readDialogOids(page) {
  return page.evaluate((selector) => {
    const oid = (image) => {
      const match = ((image && (image.currentSrc || image.src)) || '').match(/(O1CN[A-Za-z0-9]+)/);
      return match ? match[1] : null;
    };
    return [...document.querySelectorAll(selector + ' .sku-item')].map((row) => {
      const image = row.querySelector('.sku-image-container img');
      return oid(image);
    });
  }, DIALOG);
}

async function selectRow(page, index) {
  const row = page.locator(DIALOG + ' .sku-item').nth(index);
  await row.scrollIntoViewIfNeeded().catch(() => {});
  await row.click();
  return waitUntil(
    () =>
      page
        .locator(DIALOG + ' .sku-item')
        .nth(index)
        .evaluate((el) => el.classList.contains('focused'))
        .catch(() => false),
    { timeoutMs: 5000, intervalMs: 150 }
  );
}

async function chooseImageByOid(page, oid) {
  let frame = page.frames().find((candidate) => candidate.url().includes(PICKER));
  if (!frame) return { ok: false, reason: '素材中心 iframe 不存在' };

  const ready = await waitForPickerContent(page, { timeoutMs: 10000 });
  if (!ready.ok) return { ok: false, reason: '素材中心内容加载超时' };

  const all = await switchToAllImages(page);
  if (!all.ok) return { ok: false, reason: all.reason || '切到「全部图片」失败' };

  frame = page.frames().find((candidate) => candidate.url().includes(PICKER)) || frame;
  const image = frame.locator('img[src*="' + oid + '"]').first();
  const found = await waitUntil(
    async () => (await image.count()) && (await image.isVisible().catch(() => false)),
    { timeoutMs: 6000, intervalMs: 250 }
  );
  if (!found.ok) return { ok: false, reason: '素材中心没有找到本次图片 ' + oid };

  await image.click();
  return { ok: true };
}

async function readTableOids(page) {
  return page.evaluate(() => {
    const oid = (image) => {
      const match = ((image && (image.currentSrc || image.src)) || '').match(/(O1CN[A-Za-z0-9]+)/);
      return match ? match[1] : null;
    };
    return [...document.querySelectorAll('td[id$="-skuPicture"]')]
      .sort((left, right) => {
        const leftIndex = Number((left.id.match(/^(\d+)/) || [])[1]);
        const rightIndex = Number((right.id.match(/^(\d+)/) || [])[1]);
        return leftIndex - rightIndex;
      })
      .map((cell) => oid(cell.querySelector('img')));
  });
}

function sameArray(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function main() {
  const dir = getArg('dir');
  if (!dir) {
    console.error('用法: node fill-sku-search-images.js --dir <产品图片目录> [--include-white-sku]');
    process.exit(1);
  }

  const outRoot = path.resolve(getArg('out') || path.join(process.cwd(), '_listing-work'));
  const includeWhiteSku = process.argv.includes('--include-white-sku');
  const assets = loadAssets(dir, { includeWhiteBgAsSku: includeWhiteSku });
  if (assets.issues.length) {
    console.error('SKU搜索主图预检失败：\n  - ' + assets.issues.join('\n  - '));
    process.exit(1);
  }

  const baseNames = Object.values(assets.sku).map((file) =>
    path.basename(file).replace(/\.[^.]+$/, '')
  );
  if (!baseNames.length) {
    console.error('目录里没有可映射到 SKU 搜索主图的颜色图');
    process.exit(1);
  }

  const manifest = loadUploadManifest(outRoot);
  const expectedOids = baseNames.map((name) => manifest.map.get(name) || null);
  if (expectedOids.some((oid) => !oid)) {
    console.error(
      '本次上传清单缺少图片：' +
        baseNames.filter((name, index) => !expectedOids[index]).join('、')
    );
    process.exit(1);
  }

  const { context } = await connect();
  const page = findPublishPage(context);
  if (!page) throw new Error('没找到发布页');
  await page.bringToFront().catch(() => {});
  await sleep(500);

  const opened = await openDialog(page);
  if (!opened.ok) throw new Error(opened.reason);

  const rowCount = await page.locator(DIALOG + ' .sku-item').count();
  if (rowCount !== baseNames.length) {
    throw new Error('SKU搜索主图行数 ' + rowCount + '，与目标图片 ' + baseNames.length + ' 张不一致');
  }

  const picked = [];
  for (let index = 0; index < baseNames.length; index++) {
    const selected = await selectRow(page, index);
    if (!selected.ok) throw new Error('第 ' + (index + 1) + ' 行 SKU 没有选中');

    const name = baseNames[index];
    const oid = expectedOids[index];
    const search = await searchPickerByName(page, name + '.jpg');
    if (!search.ok) throw new Error(name + ' 搜索失败：' + (search.reason || '未知原因'));

    const chosen = await chooseImageByOid(page, oid);
    if (!chosen.ok) throw new Error(name + ' 填充失败：' + chosen.reason);

    const rowOid = (await readDialogOids(page))[index];
    if (rowOid !== oid) {
      throw new Error('第 ' + (index + 1) + ' 行写入后回读不一致：' + rowOid + ' / ' + oid);
    }
    picked.push({ row: index + 1, name, oid });
    console.log('   ' + (index + 1) + '/' + baseNames.length + ' ' + name + ' → ' + oid);
  }

  const confirm = page.locator(DIALOG + ' button').filter({ hasText: /^确定$/ }).first();
  if (!(await confirm.count())) throw new Error('没有找到弹窗「确定」');
  await confirm.click();
  const closed = await waitUntil(async () => !(await dialogOpen(page)), {
    timeoutMs: 10000,
    intervalMs: 250,
    minMs: 400,
  });
  if (!closed.ok) throw new Error('点击「确定」后弹窗没有关闭');

  const actualOids = await readTableOids(page);
  if (!sameArray(expectedOids, actualOids)) {
    throw new Error(
      '表格 SKU搜索主图回读不一致：期望 ' +
        expectedOids.join(',') +
        ' / 实际 ' +
        actualOids.join(',')
    );
  }

  const risk = await detectRiskSignals(page);
  if (risk.length) throw new Error('出现风控信号：' + risk.map((item) => item.id).join(','));

  console.log('');
  console.log('SKU搜索主图已填充并通过表格回读：' + actualOids.join(','));
  console.log('=== 未提交商品。 ===');
  process.exit(0);
}

main().catch(async (error) => {
  console.error('SKU搜索主图填充失败: ' + error.message);
  const outDir = path.join(
    path.resolve(getArg('out') || path.join(process.cwd(), '_listing-work')),
    'sku-search-' + new Date().toISOString().replace(/[:.]/g, '-')
  );
  ensureDir(outDir);
  try {
    const { context } = await connect();
    const page = findPublishPage(context);
    if (page) {
      const file = await screenshot(page, outDir, 'failure', { always: true });
      if (file) console.error('失败截图: ' + file);
    }
  } catch {
    // 原始错误优先，诊断截图失败不覆盖它。
  }
  process.exit(1);
});
