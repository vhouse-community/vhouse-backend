import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
const file=process.argv[2];
if(!file)throw new Error('Usage: node scripts/oauth-keys.mjs /private/path/oauth.env');
const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwks={keys:[{...privateKey.export({format:'jwk'}),kid:randomBytes(8).toString('hex'),alg:'RS256',use:'sig'}]};
await writeFile(file,`OAUTH_JWKS='${JSON.stringify(jwks)}'\nOAUTH_COOKIE_KEYS=${randomBytes(32).toString('hex')}\n`,{mode:0o600,flag:'wx'});
console.log('OAuth signing and cookie keys written to the requested private file.');
