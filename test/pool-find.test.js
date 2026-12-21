import test from 'node:test';
import assert from 'node:assert/strict';
import { execute as search, checkGrounding } from '../src/gemini/features/search.js';
import { execute as analyze, decodeAsset, verifyEvidence } from '../src/gemini/features/analyze.js';

const identity = 'a'.repeat(64);
const asset = { filename: 'sample.txt', mimeType: 'text/plain', bytes: Buffer.from('first\nsecond') };
const answer = JSON.stringify({answer:'second',evidence:[{line:2,quote:'second'}]});

function fixture(name, input, { reply, upload = true, beforeSend, mismatch = false, priorText = answer } = {}) {
  const events = [];
  const page = {
    path: '/app',
    async evaluate(expression, signal, beforeDispatch) {
      if (expression.startsWith('location.origin')) return '/app/remote1';
      const phase = expression.match(/"phase":"([^"]+)"/)?.[1];
      events.push(phase);
      beforeDispatch?.();
      const data = {
        preflight: {count:input.operation === 'followUp' ? 1 : 0, priorText, uploadSelector:'input-area input[type=file]'},
        'select-search':{selected:true},
        'upload-status': {ready:true},
        compose: {count:input.operation === 'followUp' ? 1 : 0}, submit:{submitted:true},
        reply: {text:answer, model:'Pro', turnId:'real-turn', attachment:asset.filename, ...reply},
      }[phase];
      return { identity: mismatch ? 'b'.repeat(64) : identity, ...data };
    },
    ...(upload && { async upload(selector, assets) {
      assert.equal(selector, 'input-area input[type=file]');
      assert.deepEqual(assets, [asset]);
      events.push('upload');
    }}),
  };
  return { events, ctx:{
    account:{id:'test',browser:'test',enabled:true,identity,verified:{[name]:[input.operation]}},
    name,input:{requestId:'test',...input}, model:'Pro', deadline:Date.now()+10000, signal:AbortSignal.timeout(5000),
    page, session:{page:async()=>page}, beforeSend:beforeSend ?? (()=>events.push('authorized')),
    markAttempt:()=>events.push('attempt'), onConversation:id=>events.push(id),
    readAsset:async ref=>{ assert.equal(ref,'ref'); return asset; },
  }};
}
test('native upload, readiness, one submit, identity and evidence readback', async()=>{
  const {ctx,events}=fixture('gemini.analyze',{operation:'analyze',prompt:'question',inputRefs:['ref']});
  const result=await analyze(ctx);
  assert.equal(result.externalConversationId,'remote1');
  assert.equal(result.evidence[0].quote,'second');
  assert.equal(events.filter(e=>e==='attempt').length,1);
  assert.ok(events.indexOf('upload')<events.indexOf('upload-status'));
  assert.ok(events.indexOf('upload-status')<events.indexOf('attempt'));
  assert.equal(events[events.indexOf('attempt')-1],'authorized');
});
test('missing native upload and identity mismatch fail before submit', async()=>{
  for (const options of [{upload:false},{mismatch:true}]) {
    const {ctx,events}=fixture('gemini.analyze',{operation:'analyze',prompt:'question',inputRefs:['ref']},options);
    await assert.rejects(analyze(ctx));
    assert.ok(!events.includes('attempt'));
  }
});
test('search requires native citation matched to answer and URL',async()=>{
  const url='https://example.com/doc';
  const reply={text:'Fact',sources:[{title:'Example',url}],citations:[{answerSpan:'Fact',url}]};
  const {ctx,events}=fixture('gemini.search',{operation:'search',query:'query'},{reply});
  assert.equal((await search(ctx)).citations[0].sourceId,'source-1');
  assert.equal(events.filter(e=>e==='attempt').length,1);
  assert.throws(()=>checkGrounding({...reply,citations:[{answerSpan:'Made up',url}]}));
  assert.throws(()=>checkGrounding({...reply,sources:[]}));
  assert.throws(()=>checkGrounding({...reply,citations:[{answerSpan:'Fact',url:'https://other.example/doc'}]}));
});
test('unsupported constraints and unverified account do not touch page',async()=>{
  const {ctx,events}=fixture('gemini.search',{operation:'search',query:'query',dateFrom:'2026-01-01'});
  await assert.rejects(search(ctx), /filters/);
  delete ctx.input.dateFrom;
  ctx.account.verified={};
  await assert.rejects(search(ctx), /verified/);
  assert.deepEqual(events,[]);
});
test('attachment evidence and format validation',()=>{
  assert.equal(decodeAsset(asset).kind,'text');
  assert.throws(()=>decodeAsset({...asset,filename:'../sample.txt'}));
  assert.throws(()=>verifyEvidence(answer.replace('second','bad').replace('"quote":"second"','"quote":"bad"'),decodeAsset(asset),'ref'));
  const pdf={filename:'sample.pdf',mimeType:'application/pdf',bytes:Buffer.from('%PDF-1.4\n%%EOF')};
  assert.equal(decodeAsset(pdf).kind,'pdf');
  const png=Buffer.alloc(33); Buffer.from([137,80,78,71,13,10,26,10]).copy(png);png.write('IHDR',12);png.writeUInt32BE(10,16);png.writeUInt32BE(20,20);
  const material=decodeAsset({filename:'sample.png',mimeType:'image/png',bytes:png});
  assert.equal(verifyEvidence('{"answer":"shape","evidence":[{"region":[0,0,10,20],"quote":"shape"}]}',material,'ref').evidence[0].status,'modelReported');
  assert.throws(()=>verifyEvidence('{"answer":"shape","evidence":[{"region":[0,0,11,20],"quote":"shape"}]}',material,'ref'));
});

test('follow-up requires matching prior evidence and bound route',async()=>{
  const input={operation:'followUp',prompt:'more',inputRefs:['ref'],conversationId:'local',externalConversationId:'remote1',expectedTurnId:'prior-turn'};
  const {ctx,events}=fixture('gemini.analyze',input);
  ctx.session.page=async path=>{assert.equal(path,'/app/remote1');return ctx.page;};
  const result=await analyze(ctx);
  assert.equal(result.parentTurnId,'prior-turn');
  assert.ok(!events.includes('remote1'));
  const bad=fixture('gemini.analyze',input,{priorText:'unrelated conversation'});
  await assert.rejects(analyze(bad.ctx));
  assert.ok(!bad.events.includes('upload'));
});
test('denial before submission never marks or retries', async()=>{
  const {ctx,events}=fixture('gemini.search',{operation:'search',query:'query'},{beforeSend:()=>false});
  await assert.rejects(search(ctx),/Authorization/);
  assert.equal(events.filter(e=>e==='submit').length,0);
  assert.ok(!events.includes('attempt'));
});
