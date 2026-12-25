// Local files that are never uploaded, whoever names them: keys, cookies, credentials,
// browser profiles and this service's own data. A miss is costlier than a false refusal,
// which the caller can work around by copying the file elsewhere.
import path from 'node:path';

// Directory names that mean credentials, at any depth.
const directories = new Set(['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker', 'browser-profiles',
  'user data', 'google ai maximize', 'google ai maximize direct']);
// Consecutive path segments.
const subtrees = ['.config/gcloud', '.config/gh', 'appdata/roaming/gcloud', 'appdata/roaming/github cli',
  'mozilla/firefox', 'opera software', 'microsoft/credentials', 'microsoft/protect', 'microsoft/vault',
  'microsoft/crypto'];

const names = [
  /^\.env(\..*)?$/, /\.env$/,
  /^[._](netrc|npmrc|pypirc|git-credentials|pgpass|htpasswd)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /\.(pem|key|p12|pfx|ppk|kdbx|dpapi|keystore|jks|ovpn)$/,
  /^(login data|web data|local state|key4\.db|logins\.json)$/,
  /^(service[-_]account.*|application_default_credentials|oauth_creds)\.json$/,
  /^auth\.(json|ya?ml|toml|ini|txt)$/,
];

// Words that say what a file holds, wherever they sit in its name: cookies (1).json,
// client-secret.json, secrets.prod.yaml. Longer words that merely start alike are left alone.
const held = /secret(?!ar)|credential|api[-_ .]?key/;
// Program source named after one of these is about the thing, not the thing itself.
const about = /cookie(?!cutter)|token(?!i[sz])|passw(or)?d/;
const source = /\.(py|js|ts|jsx|tsx|java|c|cc|cpp|h|hpp|go|rs|css|html)$/;

export const sensitiveFile = () => Object.assign(
  new Error('敏感文件不上传（密钥、cookie、凭据、浏览器用户目录或本服务数据目录）。确需分析请另存一份不含机密的副本。'),
  { sensitive: true });

export function sensitivePath(file) {
  const segments = path.resolve(file).toLowerCase().split(/[\\/]+/);
  const name = segments.pop();
  const joined = '/' + segments.join('/') + '/';
  return segments.some(segment => directories.has(segment))
    || subtrees.some(subtree => joined.includes('/' + subtree + '/'))
    || names.some(pattern => pattern.test(name))
    || held.test(name) || (about.test(name) && !source.test(name));
}

const secrets = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----\s*[\r\n]/,
  /^# (Netscape )?HTTP Cookie File/m,
  /"private_key"\s*:\s*"-----BEGIN/,
  /\baws_secret_access_key\s*=\s*\S{20}/i,
  /"client_secret"\s*:\s*"[^"]{8,}"[\s\S]{0,2000}"refresh_token"\s*:\s*"[^"]{8,}"/,
];

// The same for what a file holds, whatever it is called. Compressed formats cannot be looked into.
export function secretContent(bytes) {
  // A byte order mark or blank lines in front must not hide a file's first line.
  const text = bytes.toString('latin1').replace(/^(?:\xef\xbb\xbf|\s)+/, '');
  return secrets.some(pattern => pattern.test(text));
}
