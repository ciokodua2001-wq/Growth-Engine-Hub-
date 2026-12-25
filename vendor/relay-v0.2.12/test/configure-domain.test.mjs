import test from 'node:test';
import assert from 'node:assert/strict';
import {parseEnv} from 'node:util';
import {configureDomain,origin} from '../configure-domain.mjs';

test('domain setup preserves credentials and vault, disables live publishing, and configures only requested subdomain',()=>{
 const original='HUB_MODE=simulation\nHUB_VAULT_KEY='+ 'a'.repeat(64)+'\nHUB_PUBLIC_PROXY_KEY='+ 'q'.repeat(64)+'\nFACEBOOK_CLIENT_SECRET="private # value"\nHUB_LIVE_PUBLISH=1\n';
 const e=parseEnv(configureDomain(original,{existingVault:true}));
 assert.equal(e.HUB_VAULT_KEY,'a'.repeat(64));assert.equal(e.HUB_PUBLIC_PROXY_KEY,'q'.repeat(64));assert.equal(e.FACEBOOK_CLIENT_SECRET,'private # value');assert.equal(e.HUB_MODE,'live');assert.equal(e.HUB_LIVE_PUBLISH,'0');assert.equal(e.HUB_CALLBACK_ORIGIN,origin);assert.equal(e.HUB_MEDIA_ORIGIN,origin);assert.equal(e.HUB_GATEWAY_PORT,'4318');
});
test('domain setup generates new private keys only if needed and refuses to overwrite unrecoverable vault or duplicate settings',()=>{
 const e=parseEnv(configureDomain('HUB_MODE=simulation\nHUB_VAULT_KEY=\n'));
 assert.match(e.HUB_VAULT_KEY,/^[a-f0-9]{64}$/);assert.match(e.HUB_PUBLIC_PROXY_KEY,/^[a-f0-9]{64}$/);
 assert.throws(()=>configureDomain('',{existingVault:true}),/existing vault/);
 assert.throws(()=>configureDomain('HUB_MODE=live\nHUB_MODE=simulation'),/Duplicate/);
 assert.throws(()=>configureDomain('HUB_VAULT_KEY=invalid'),/invalid/);
});
test('local test setup removes public ingress and enables only explicit real local posts while preserving unrelated credentials',()=>{
 const first=configureDomain('FACEBOOK_CLIENT_SECRET=secret\n');
 const e=parseEnv(configureDomain(first,{localTest:true}));assert.equal(e.HUB_LOCAL_TEST,'1');assert.equal(e.HUB_LIVE_PUBLISH,'1');assert.equal(e.HUB_CALLBACK_ORIGIN,'');assert.equal(e.HUB_MEDIA_ORIGIN,'');assert.equal(e.HUB_GATEWAY_PORT,'');assert.equal(e.FACEBOOK_CLIENT_SECRET,'secret');assert.equal(e.HUB_VAULT_KEY,parseEnv(first).HUB_VAULT_KEY);
 assert.throws(()=>configureDomain('HUB_DATA_DIR=existing-live',{localTest:true}),/separate/);
});
