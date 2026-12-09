const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const packageJsonPath = path.join(__dirname, '..', 'package.json');

function getViewTitleMenus(packageJson) {
  return (packageJson.contributes?.menus?.['view/title'] || []).filter(
    (entry) => entry.when === 'view == agentchatbus.setup',
  );
}

test('setup view title menus expose retry, full logs, and server settings recovery actions', () => {
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  const setupMenus = getViewTitleMenus(packageJson);

  assert.deepEqual(
    setupMenus.map((entry) => ({ command: entry.command, group: entry.group })),
    [
      { command: 'agentchatbus.retrySetup', group: 'navigation@1' },
      { command: 'agentchatbus.openFullLog', group: 'navigation@2' },
      { command: 'agentchatbus.serverSettings', group: 'navigation@3' },
    ],
  );
});