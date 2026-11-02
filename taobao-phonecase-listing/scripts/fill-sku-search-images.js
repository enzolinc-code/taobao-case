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
const { inferColorIndexes } = require('./lib/sku-search');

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

async function readRowTexts(page) {
  return page.evaluate((selector) =>
    [...document.querySelectorAll(selector + ' .sku-item')].map((row) =>
      String(row.innerText || '').replace(/\s+/g, ' ').trim()
    ),
    DIALOG
  );
}

async function readProgress(page) {
  return page.evaluate((selector) => {
    const dialog = document.querySelector(selector);
    if (!dialog) return { filled: 0, total: 0, text: '' };
    const text = [...dialog.querySelectorAll('*')]
      .map((element) => String(element.innerText || '').trim())
      .find((value) => /^\d+\/\d+$/.test(value)) || '';
    const match = text.match(/^(\d+)\/(\d+)$/);
    return match
      ? { filled: Number(match[1]), total: Number(match[2]), text }
      : { filled: 0, total: 0, text };
  }, DIALOG);
}

async function focusedRowIndex(page) {
  return page.evaluate((selector) => {
    const rows = [...document.querySelectorAll(selector + ' .sku-item')];
    return rows.findIndex((row) => row.classList.contains('focused'));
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

async function prepareImages(page, baseNames, expectedOids) {
  const ready = await waitForPickerContent(page, { timeoutMs: 10000 });
  if (!ready.ok) return { ok: false, reason: '素材中心内容加载超时' };

  const all = await switchToAllImages(page);
  if (!all.ok) return { ok: false, reason: all.reason || '切到「全部图片」失败' };

  const searchTerm = baseNames.every((name) => name.startsWith('SKU_')) ? 'SKU_' : 'SKU';
  const search = await searchPickerByName(page, searchTerm);
  if (!search.ok) return { ok: false, reason: search.reason || 'SKU 图片搜索失败' };

  const frame = page.frames().find((candidate) => candidate.url().includes(PICKER));
  if (!frame) return { ok: false, reason: '素材中心 iframe 不存在' };
  const locators = [];
  for (let index = 0; index < expectedOids.length; index += 1) {
    const oid = expectedOids[index];
    const locator = frame.locator('img[src*="' + oid + '"]').first();
    const found = await waitUntil(
      async () => (await locator.count()) && (await locator.isVisible().catch(() => false)),
      { timeoutMs: 6000, intervalMs: 250 }
    );
    if (!found.ok) return { ok: false, reason: '素材中心没有找到 ' + baseNames[index] + '（' + oid + '）' };
    locators.push(locator);
  }
  return { ok: true, locators };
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

  const rowTexts = await readRowTexts(page);
  const rowCount = rowTexts.length;
  if (!rowCount || rowCount % baseNames.length !== 0) {
    throw new Error(
      'SKU搜索主图行数 ' + rowCount + '，无法按 ' + baseNames.length + ' 张颜色图分组'
    );
  }

  const colorIndexes = inferColorIndexes(rowTexts, baseNames);
  const groupCounts = baseNames.map((_, colorIndex) =>
    colorIndexes.filter((value) => value === colorIndex).length
  );
  const expectedPerColor = rowCount / baseNames.length;
  if (groupCounts.some((count) => count !== expectedPerColor)) {
    throw new Error('SKU 颜色行分组不均衡：' + JSON.stringify(groupCounts));
  }
  console.log(
    'SKU 搜索主图：' + rowCount + ' 行，按 ' + baseNames.length +
    ' 个颜色分组（每组 ' + expectedPerColor + ' 行）'
  );

  const before = await readProgress(page);
  const focused = await focusedRowIndex(page);
  let startIndex = 0;
  if (before.filled >= rowCount) {
    startIndex = rowCount;
  } else if (before.filled === focused) {
    startIndex = Math.max(0, focused);
  }
  if (before.filled > 0) {
    console.log('  检测到已完成 ' + before.filled + '/' + rowCount + '，从第 ' + (startIndex + 1) + ' 行继续');
  }

  const prepared = await prepareImages(page, baseNames, expectedOids);
  if (!prepared.ok) throw new Error(prepared.reason);

  const expectedForRows = colorIndexes.map((colorIndex) => expectedOids[colorIndex]);
  if (startIndex >= rowCount) {
    console.log('  全部行已填充，直接核对并确认');
  } else {
    const startedAt = Date.now();
    for (let index = startIndex; index < rowCount; index += 1) {
      const currentFocus = await focusedRowIndex(page);
      if (currentFocus !== index) {
        const selected = await selectRow(page, index);
        if (!selected.ok) throw new Error('第 ' + (index + 1) + ' 行 SKU 没有选中');
      }

      const colorIndex = colorIndexes[index];
      await prepared.locators[colorIndex].click();
      const advanced = await waitUntil(
        async () => {
          const progress = await readProgress(page);
          return progress.filled > index || (index === rowCount - 1 && progress.filled >= rowCount);
        },
        { timeoutMs: 5000, intervalMs: 100 }
      );
      if (!advanced.ok) {
        throw new Error(
          '第 ' + (index + 1) + ' 行（' + baseNames[colorIndex] + '）填充后进度没有前进'
        );
      }

      if ((index + 1) % 25 === 0 || index === rowCount - 1) {
        const progress = await readProgress(page);
        const seconds = Math.round((Date.now() - startedAt) / 1000);
        console.log('  进度 ' + progress.text + '，已用 ' + seconds + ' 秒');
      }
    }
  }

  const filled = await readProgress(page);
  if (filled.filled !== rowCount) {
    throw new Error('填充完成后进度仍为 ' + filled.text + '，期望 ' + rowCount + '/' + rowCount);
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
  let expectedForTable = expectedOids;
  if (actualOids.length === expectedForRows.length) {
    expectedForTable = expectedForRows;
  } else if (actualOids.length > expectedOids.length && actualOids.length < expectedForRows.length) {
    // 平台表格会虚拟化，只保留当前可见的一段行；用同一行前缀回读校验。
    expectedForTable = expectedForRows.slice(0, actualOids.length);
    console.log(
      '  表格当前仅渲染 ' + actualOids.length + '/' + expectedForRows.length +
      ' 行，按可见前缀回读；弹窗内完整进度为 ' + filled.text
    );
  }
  if (!sameArray(expectedForTable, actualOids)) {
    throw new Error(
      '表格 SKU搜索主图回读不一致：期望 ' +
        expectedForTable.join(',') +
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
