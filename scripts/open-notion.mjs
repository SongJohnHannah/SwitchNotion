import { stateRoot } from './prepare-desktop.mjs';
import { openRunningWindow } from './runtime-health.mjs';
if (await openRunningWindow({ root: stateRoot, target: 'notion' })) console.log(JSON.stringify({ opened: true, reusedRunningPrototype: true }));
else {
  process.env.NOTION_SWITCH_OPEN_SETTINGS = '0';
  await import('./start-desktop.mjs');
}
