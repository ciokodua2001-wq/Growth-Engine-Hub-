import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyLocalRestart,localListenerPid} from '../lib/restart-local.mjs';

const disk={mode:'live',accounts:{facebook:{id:'owned-page'}},batches:[{id:'batch',jobs:[{id:'job',channel:'facebook',status:'accepted',externalId:'receipt'}]}]};
test('restart verifies the exact local lab and refuses a different account store or in-flight publication',()=>{
 const live={...structuredClone(disk),localTest:true};assert.equal(verifyLocalRestart(live,disk),true);
 assert.throws(()=>verifyLocalRestart({...live,localTest:false},disk),/isolated/);
 assert.throws(()=>verifyLocalRestart({...live,accounts:{facebook:{id:'different-page'}}},disk),/does not match/);
 const active=structuredClone(live);active.batches[0].jobs[0].status='processing';assert.throws(()=>verifyLocalRestart(active,disk),/pending or processing/);
 assert.throws(()=>verifyLocalRestart({mode:'live',localTest:true,batches:[],accounts:{}},{mode:'live',batches:[],accounts:{}}),/Could not identify/);
});
test('restart selects only one listener on the exact IPv4 loopback port',()=>{
 const sample='  TCP    127.0.0.1:4317    0.0.0.0:0   LISTENING   98123\r\n  TCP    127.0.0.1:4317    127.0.0.1:50001   ESTABLISHED   98123\r\n  TCP    0.0.0.0:443    0.0.0.0:0   LISTENING   55555';
 assert.equal(localListenerPid(sample,4317),98123);assert.throws(()=>localListenerPid(sample.replace('127.0.0.1:4317','0.0.0.0:4317'),4317),/single Relay listener/);assert.throws(()=>localListenerPid(sample+'\r\n TCP 127.0.0.1:4317 0.0.0.0:0 LISTENING 98124',4317),/single Relay listener/);
});
