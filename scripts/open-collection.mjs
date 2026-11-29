import { stateRoot } from './prepare-desktop.mjs';
import { openRunningWindow } from './runtime-health.mjs';
if (await openRunningWindow({ root: stateRoot, target: 'collection' })) console.log(JSON.stringify({ opened: true, reusedRunningPrototype: true }));
else {
  process.env.NOTION_SWITCH_OPEN_COLLECTION = '1';
  await import('./start-desktop.mjs');
}
