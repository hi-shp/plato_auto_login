const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../../content.js'),'utf8');
function setup(){
  let now=1000;
  const context=vm.createContext({WeakMap,Date:class extends Date{static now(){return now;}},
    getComputedStyle:el=>({display:el.display||'block',visibility:'visible'})});
  const start=source.indexOf('const SiteNotice =');
  vm.runInContext(source.slice(start,source.indexOf('const attemptLogin =',start))+';this.helper=SiteNotice;',context);
  const root={isConnected:true,getClientRects:()=>[{}]};
  const button={isConnected:true,getClientRects:()=>[{}],getAttribute:()=>null,clicks:0,click(){this.clicks++;}};
  return {helper:context.helper,root,button,advance(ms){now+=ms;}};
}
test('a failed official close remains retryable with bounded backoff',()=>{
  const s=setup();s.button.click=()=>{s.button.clicks++;throw Error('fixture-only');};
  s.helper.close(s.root,s.button);s.helper.close(s.root,s.button);
  assert.equal(s.button.clicks,1);
  s.advance(500);s.helper.close(s.root,s.button);assert.equal(s.button.clicks,2);
  s.advance(1499);s.helper.close(s.root,s.button);assert.equal(s.button.clicks,2);
  s.advance(1);s.helper.close(s.root,s.button);assert.equal(s.button.clicks,3);
});
test('hidden or disabled notices are not clicked; enabling a button is retryable',()=>{
  const s=setup();s.button.disabled=true;s.helper.close(s.root,s.button);assert.equal(s.button.clicks,0);
  s.button.disabled=false;s.root.display='none';s.helper.close(s.root,s.button);assert.equal(s.button.clicks,0);
  s.root.display='block';s.helper.close(s.root,s.button);assert.equal(s.button.clicks,1);
});
test('successful official closure leaves a reused node eligible for its next notice',()=>{
  const s=setup();s.button.click=()=>{s.button.clicks++;s.root.display='none';};
  s.helper.close(s.root,s.button);assert.equal(s.button.clicks,1);
  s.root.display='block';s.helper.close(s.root,s.button);assert.equal(s.button.clicks,2);
});
test('a replacement official button is not blocked by the previous button attempt',()=>{
  const s=setup();s.helper.close(s.root,s.button);
  const replacement={...s.button,clicks:0};s.helper.close(s.root,replacement);assert.equal(replacement.clicks,1);
});
