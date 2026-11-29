import { stateRoot } from './prepare-desktop.mjs';
import { openRunningWindow } from './runtime-health.mjs';
if (await openRunningWindow({ root: stateRoot, target: 'settings' })) console.log(JSON.stringify({ opened: true, reusedRunningPrototype: true }));
else {
  process.env.NOTION_SWITCH_OPEN_SETTINGS = '1';
  await import('./start-desktop.mjs');
}
