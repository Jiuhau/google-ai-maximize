import { importAsset, importTaskAsset } from './gemini/assets.js';
import { dataHome } from './data-home.js';

try {
  const home = dataHome();
  const [action, accountId, fileOrTask, filename] = process.argv.slice(2);
  let result;
  if (action === 'import' && process.argv.length === 5) {
    result = await importAsset(home, accountId, fileOrTask);
  } else if (action === 'import-task' && process.argv.length === 6) {
    result = await importTaskAsset(home, accountId, fileOrTask, filename);
  } else {
    throw new Error('Usage: assets-cli.js import <accountId> <file> | import-task <accountId> <taskId> <filename>');
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.code ? 'Local asset import failed' : error.message);
  process.exitCode = 1;
}
