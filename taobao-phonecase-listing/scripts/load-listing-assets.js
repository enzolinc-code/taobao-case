#!/usr/bin/env node
'use strict';

// 读取一个产品图片目录，按命名规则把四类图归位，并做自检。
// 目录名 = 标题前缀。不碰浏览器，可以放心反复跑。

const fs = require('fs');
const path = require('path');
const { getArg, readJson } = require('./lib/browser');
const modelRegistry = require('./lib/model-registry');

// 同时支持两套命名：
//   标准线稿库：主图_ / 主图3比4_ / SKU_ / 详情图_
//   抖店导出库：800x800- / 750x1000- / SKU1..4 / 详情1..N
// 旧库继续可用；新导出的商品目录不再需要先批量改名。
const GROUPS = [
  {
    key: 'main34',
    label: '3:4 主图',
    max: 5,
    required: true,
    aliases: [
      { scheme: 'legacy', re: /^主图3比4_(\d+)\.[^.]+$/i },
      { scheme: 'taobao-export', re: /^750x1000-(\d+)\.[^.]+$/i },
    ],
  },
  {
    key: 'main',
    label: '1:1 主图',
    max: 5,
    required: true,
    aliases: [
      { scheme: 'legacy', re: /^主图_(\d+)\.[^.]+$/i },
      { scheme: 'taobao-export', re: /^800x800-(\d+)\.[^.]+$/i },
    ],
  },
  {
    key: 'sku',
    label: 'SKU 颜色图',
    aliases: [
      { scheme: 'legacy', re: /^SKU_(.+)\.[^.]+$/i },
      { scheme: 'taobao-export', re: /^SKU(\d+)\.[^.]+$/i },
    ],
  },
  {
    key: 'detail',
    label: '详情页图',
    max: 8,
    required: true,
    aliases: [
      { scheme: 'legacy', re: /^详情图_(\d+)\.[^.]+$/i },
      { scheme: 'taobao-export', re: /^详情(\d+)\.[^.]+$/i },
    ],
  },
];

const SKIP_RE = /^(?:0?删除|_)/i;

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function naturalSort(a, b) {
  const numA = Number((a.match(/(\d+)(?=\.[^.]+$)/) || [])[1] || 0);
  const numB = Number((b.match(/(\d+)(?=\.[^.]+$)/) || [])[1] || 0);
  if (numA !== numB) return numA - numB;
  return a.localeCompare(b, 'zh-CN');
}

function classify(name) {
  for (const group of GROUPS) {
    for (const alias of group.aliases) {
      const match = name.match(alias.re);
      if (match) {
        return {
          group,
          scheme: alias.scheme,
          value: match[1],
          ordinal: /^\d+$/.test(match[1]) ? Number(match[1]) : null,
        };
      }
    }
  }
  return null;
}

// 颜色轴：优先找名为「颜色分类」的轴，否则取取值最少的那个轴
function colorAxis(item, itemDir) {
  const resolved = modelRegistry.resolveItemAxes(item, itemDir, {});
  const axes = resolved.axes || {};
  if (axes['颜色分类']) return { name: '颜色分类', values: axes['颜色分类'] };
  const names = Object.keys(axes);
  if (!names.length) return null;
  const pick = names.reduce((best, name) =>
    axes[name].length < axes[best].length ? name : best
  , names[0]);
  return { name: pick, values: axes[pick] };
}

function loadAssets(dir, options = {}) {
  const root = path.resolve(dir);
  const issues = [];
  const warnings = [];
  const result = {
    dir: root,
    folderName: path.basename(root),
    namingScheme: null,
    main: [],
    main34: [],
    sku: {},
    detail: [],
    whiteBg: null,
    skuUnmatched: [],
  };

  if (!fs.existsSync(root)) {
    return { ...result, issues: ['找不到目录: ' + root], warnings };
  }

  const files = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => IMAGE_EXT.has(path.extname(name).toLowerCase()))
    .sort(naturalSort);

  if (!files.length) issues.push('目录里没有任何图片文件（支持 jpg/jpeg/png/webp）');

  const colorValues = options.colors || null;
  const matchedColors = new Set();
  const skuCandidates = [];
  const schemes = new Set();

  for (const name of files) {
    if (SKIP_RE.test(name)) continue;
    const match = classify(name);
    if (!match) {
      warnings.push('无法归类，文件名不符合当前两套命名方案: ' + name);
      continue;
    }
    const { group, scheme, value, ordinal } = match;
    schemes.add(scheme);
    const full = path.join(root, name);

    if (group.key === 'sku') {
      skuCandidates.push({ name, full, scheme, value, ordinal });
    } else {
      result[group.key].push({ name, full, ordinal });
    }
  }

  for (const group of GROUPS) {
    if (group.key === 'sku') continue;
    const list = result[group.key].sort((left, right) => naturalSort(left.name, right.name));
    // 抖店导出目录的详情图数量会随批次变化（当前已见 10、11 张）；
    // 对这类目录不截断，避免静默漏掉详情11.jpg。
    const max = group.key === 'detail' && schemes.has('taobao-export') ? Infinity : group.max;
    if (group.required && !list.length) issues.push(group.label + ' 一张都没有（必填）');
    if (max && list.length > max) {
      const dropped = list.slice(max).map((item) => item.name);
      warnings.push(
        group.label + ' 有 ' + list.length + ' 张，超过上限 ' + max +
          ' 张，只取前 ' + max + ' 张；未使用: ' + dropped.join('、')
      );
      result[group.key] = list.slice(0, max).map((item) => item.full);
    } else {
      result[group.key] = list.map((item) => item.full);
    }
  }

  result.namingScheme = schemes.size === 1 ? [...schemes][0] : [...schemes].join('+') || null;
  if (schemes.size > 1) {
    issues.push('同一目录混用了多套图片命名：' + [...schemes].join(' + '));
  }

  const sortedSku = skuCandidates.sort((left, right) => naturalSort(left.name, right.name));
  if (schemes.has('taobao-export')) {
    const first = sortedSku.find((item) => item.ordinal === 1);
    result.whiteBg = first ? first.full : null;
    for (const item of sortedSku) {
      if (item.ordinal === 1 && !options.includeWhiteBgAsSku) continue;
      const colorIndex = item.ordinal >= 1
        ? item.ordinal - (options.includeWhiteBgAsSku ? 1 : 2)
        : -1;
      const target = colorValues && colorValues[colorIndex]
        ? colorValues[colorIndex]
        : String(item.ordinal || item.value);
      if (result.sku[target]) {
        warnings.push('颜色「' + target + '」有多张 SKU 图，只用第一张: ' + item.name);
      } else {
        result.sku[target] = item.full;
      }
      matchedColors.add(target);
    }
  } else {
    for (const item of sortedSku) {
      let target = item.value;
      if (colorValues && colorValues.length && !colorValues.includes(target)) {
        const ordinal = Number((target.match(/^(\d+)/) || [])[1]);
        if (ordinal >= 1 && ordinal <= colorValues.length) {
          target = colorValues[ordinal - 1];
          warnings.push('SKU 图按序号对应：「' + item.value + '」→ 第 ' + ordinal + ' 个颜色「' + target + '」');
        }
      }
      if (result.sku[target]) {
        warnings.push('颜色「' + target + '」有多张 SKU 图，只用第一张: ' + item.name);
      } else {
        result.sku[target] = item.full;
      }
      matchedColors.add(target);
    }
    result.whiteBg = Object.values(result.sku)[0] || null;
  }

  if (colorValues && colorValues.length) {
    for (const color of colorValues) {
      if (!result.sku[color]) issues.push('颜色「' + color + '」没有 SKU 图');
    }
    for (const color of matchedColors) {
      if (!colorValues.includes(color)) {
        result.skuUnmatched.push(color);
        issues.push(
          'SKU 图「' + color + '」在颜色轴里不存在。当前颜色轴的值是: ' + colorValues.join(' / ')
        );
      }
    }
  }

  return { ...result, issues, warnings };
}

function main() {
  const dir = getArg('dir');
  if (!dir) {
    console.error('用法: node load-listing-assets.js --dir <产品图片目录> [--item <item.json>]');
    process.exit(1);
  }

  const itemPath = getArg('item');
  let colors = null;
  let item = null;
  if (itemPath) {
    const resolvedItem = path.resolve(itemPath);
    if (!fs.existsSync(resolvedItem)) {
      console.error('找不到 ' + resolvedItem);
      process.exit(1);
    }
    item = readJson(resolvedItem);
    const axis = colorAxis(item, path.dirname(resolvedItem));
    if (axis) colors = axis.values;
  }

  const result = loadAssets(dir, { colors });

  console.log('目录: ' + result.dir);
  console.log('标题前缀（目录名）: ' + result.folderName);
  console.log('命名方案: ' + (result.namingScheme || '未识别'));
  if (colors) console.log('颜色轴取值: ' + colors.join(' / '));
  console.log('');
  console.log('1:1 主图  : ' + result.main.length + ' 张');
  result.main.forEach((file) => console.log('    ' + path.basename(file)));
  console.log('3:4 主图  : ' + result.main34.length + ' 张');
  result.main34.forEach((file) => console.log('    ' + path.basename(file)));
  console.log('SKU 图    : ' + Object.keys(result.sku).length + ' 张');
  for (const [color, file] of Object.entries(result.sku)) {
    console.log('    ' + color + ' → ' + path.basename(file));
  }
  if (result.whiteBg) console.log('白底图    : ' + path.basename(result.whiteBg));
  console.log('详情图    : ' + result.detail.length + ' 张');
  result.detail.forEach((file) => console.log('    ' + path.basename(file)));

  if (item && item.title) {
    const title = result.folderName + item.title;
    const length = Array.from(title).length;
    console.log('');
    console.log('标题预览（目录名 + item.json 的 title）:');
    console.log('    ' + title);
    console.log('    长度 ' + length + ' 字符' + (length > 100 ? ' ❌ 超过上限 100' : ' ✅'));
  }

  if (result.warnings.length) {
    console.log('');
    console.log('提示:');
    for (const text of result.warnings) console.log('  - ' + text);
  }
  if (result.issues.length) {
    console.log('');
    console.log('问题:');
    for (const text of result.issues) console.log('  - ' + text);
  }

  console.log('');
  console.log(result.issues.length ? '自检未通过，先修上面的问题。' : '自检通过，可以进入上架流程。');
  process.exit(result.issues.length ? 1 : 0);
}

if (require.main === module) main();

module.exports = { loadAssets, GROUPS, naturalSort, classify, SKIP_RE };
