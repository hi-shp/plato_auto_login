const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname,'../../popup.js'),'utf8');
function popup(delayed=false) {
  const keys=['userId','userPw','hjsId','hjsPw','bbitsId','bbitsPw'];
  const fields=Object.fromEntries(keys.map(key=>[key,{type:key.endsWith('Pw')?'password':'text',value:'',
    events:{},addEventListener(name,fn){this.events[name]=fn;}}]));
  const writes=[];let load;
  vm.runInNewContext(source,{document:{getElementById:key=>fields[key]||null,addEventListener:(_,fn)=>fn()},
    chrome:{storage:{local:{get:(_,cb)=>{load=cb;if(!delayed)cb({hjsId:'separate',bbitsPw:'separate'});},
      set:data=>writes.push({...data})}}},setTimeout(){}});
  return {fields,writes,load,edit(key,value){fields[key].value=value;fields[key].events.input();}};
}
test('top ID/password edits mirror live, save all three and support clearing',()=>{
  const p=popup();
  p.edit('userId','anonymous');p.edit('userPw','fixture-only');
  for(const prefix of ['user','hjs','bbits']) {
    assert.equal(p.fields[prefix+'Id'].value,'anonymous');
    assert.equal(p.fields[prefix+'Pw'].value,'fixture-only');
    assert.equal(p.fields[prefix+'Pw'].type,'password');
    assert.equal(p.writes.at(-1)[prefix+'Pw'],'fixture-only');
  }
  p.edit('userId','');p.edit('userPw','');
  assert.ok(Object.values(p.fields).every(f=>f.value===''));
});
test('opening settings preserves independent saved accounts; lower edits do not propagate',()=>{
  const p=popup();assert.equal(p.fields.hjsId.value,'separate');
  assert.equal(p.fields.bbitsPw.value,'separate');
  p.edit('hjsId','other');assert.equal(p.fields.userId.value,'');assert.equal(p.fields.bbitsId.value,'');
});
test('delayed storage restore cannot overwrite typing or clear untouched settings',()=>{
  const p=popup(true);p.edit('userId','typed');
  assert.deepEqual(Object.keys(p.writes[0]).sort(),['bbitsId','hjsId','userId']);
  p.load({userId:'stale',hjsId:'stale',bbitsId:'stale',userPw:'saved',hjsPw:'saved'});
  assert.equal(p.fields.userId.value,'typed');assert.equal(p.fields.hjsId.value,'typed');
  assert.equal(p.fields.bbitsId.value,'typed');assert.equal(p.fields.hjsPw.value,'saved');
});
test('autofill change events also mirror credentials',()=>{
  const p=popup();p.fields.userPw.value='fixture-autofill';p.fields.userPw.events.change();
  assert.equal(p.fields.hjsPw.value,'fixture-autofill');assert.equal(p.fields.bbitsPw.value,'fixture-autofill');
});
