// 页面自检：抽出每个 html 里的内联脚本，只做语法解析（不执行），防止模板写坏上线才发现。

import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(process.cwd(), 'packages', 'terminals');
let bad = 0;

for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.html'))) {
  const html = fs.readFileSync(path.join(dir, file), 'utf8');
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  blocks.forEach((code, i) => {
    try {
      new Function(code);
      console.log(`  ✓ ${file} 脚本#${i + 1}`);
    } catch (err) {
      bad += 1;
      console.error(`  ✗ ${file} 脚本#${i + 1}: ${err.message}`);
    }
  });
  const stray = ['⑨', 'sets?', 'tons?', 'rotate:'].filter((t) => html.includes(t));
  if (stray.length) {
    bad += 1;
    console.error(`  ✗ ${file} 含异常字符：${stray.join(', ')}`);
  }
}

if (bad) {
  console.error(`\n页面自检失败：${bad} 处\n`);
  process.exit(1);
}
console.log('\n页面自检通过\n');
