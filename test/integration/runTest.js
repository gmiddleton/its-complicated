// Launches a real VS Code with the extension and the examples workspace.
const path = require('path');
const { runTests } = require('@vscode/test-electron');

(async () => {
  const root = path.resolve(__dirname, '..', '..');
  const workspace = process.argv[2] || path.join(root, 'examples', 'examples.code-workspace');
  try {
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'suite.js'),
      launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust', '--no-sandbox'],
      extensionTestsEnv: { DBT_LINEAGE_TEST_WORKSPACE: workspace },
    });
  } catch (err) {
    console.error('Integration tests failed', err);
    process.exit(1);
  }
})();
