import { dedupeHistory, rebuildHistoryIndex, verifyHistory } from './lib/history.ts';

const cmd = process.argv[2] || 'verify';

async function main(): Promise<void> {
  if (cmd === 'rebuild') {
    const { entries } = await rebuildHistoryIndex();
    console.log(`rebuilt index with ${entries} days`);
    return;
  }
  if (cmd === 'dedupe') {
    const apply = process.argv.includes('--apply');
    const { actions, removed, merged } = await dedupeHistory({ apply });
    console.log(`duplicate dates: ${actions.length}`);
    for (const a of actions) {
      if (a.merged) {
        console.log(`- ${a.date}: merge ${a.remove.join(' + ')} -> ${a.keep[0]}`);
      } else {
        console.log(`- ${a.date}: keep ${a.keep.join(', ')}; remove ${a.remove.join(', ')}`);
      }
    }
    if (!apply) {
      const files = actions.reduce((n, a) => n + a.remove.length, 0);
      console.log(`dry run: no files changed (would remove ${files} duplicate file(s); pass --apply to repair)`);
      return;
    }
    console.log(`applied: merged ${merged} date(s), removed ${removed} duplicate file(s); rebuilt index`);
    const { issues } = await verifyHistory();
    const errors = issues.filter((i) => i.level === 'error');
    if (errors.length) {
      for (const i of issues) console.log(`${i.level}: ${i.message}`);
      console.error(`HISTORY VERIFY FAILED: ${errors.length} error(s)`);
      process.exit(1);
    }
    return;
  }
  // default: verify
  const { issues, files, bytes } = await verifyHistory();
  console.log(`history: ${files} files, ${(bytes / 1048576).toFixed(2)}MB`);
  const errors = issues.filter((i) => i.level === 'error');
  for (const i of issues) console.log(`${i.level}: ${i.message}`);
  if (errors.length) {
    console.error(`HISTORY VERIFY FAILED: ${errors.length} error(s)`);
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
