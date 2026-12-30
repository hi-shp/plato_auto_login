"""Anonymous public notice structures; no real accounts or site requests."""
import json
import os
import subprocess
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import parse_qs, urlparse

from selenium.webdriver.support.ui import WebDriverWait
from test_extension import ROOT, launch_chrome, make_extension


PAGE = r'''<!doctype html><html><head><meta charset="utf-8"></head><body>
<main>Anonymous public notice</main>
<div class="modal show" role="alertdialog"><form><input type="file"><button type="button" class="btn-close">Important confirmation</button></form></div>
<div class="modal-backdrop" id="important-backdrop"></div>
<div class="layer-popup confirm_popup"><button class="modal_alert_close">Important alert</button></div>
<button data-action="just_close" id="unrelated">Unrelated control</button>
<script>
const q=new URLSearchParams(location.search), scenario=q.get('scenario')||'normal';
const site=location.hostname==='127.0.0.1'?'onestop':location.pathname==='/my/'?'lms':'bbits';
window.popupState={created:0,clicks:0,closed:0,protectedClicks:0};
document.querySelectorAll('.btn-close,.modal_alert_close,#unrelated').forEach(b=>b.onclick=()=>popupState.protectedClicks++);
window.addFixtureNotice=()=>{
 const root=document.createElement('div');
 if(site==='onestop'){
  root.id='popupWrap'+'_'.repeat(popupState.created);root.className='popup-wrap notice-popup-wrap noticePopup'+popupState.created+'_demo';
  root.innerHTML='<div class="popup"><div class="_subcont">Anonymous notice</div><div class="modal-footer"><input id="closeDate" value="1"><input type="checkbox" id="closecChk"><button type="button" class="close_btn" data-dismiss="modal">닫기</button></div></div>';
 }else if(site==='bbits'){
  root.dataset.module='popupuniv';root.dataset.idx=String(popupState.created+1);
  root.innerHTML='<div>Anonymous notice</div><button data-action="just_close">닫기</button>';
 }else{
  document.querySelectorAll('.modal.show[role="alertdialog"]').forEach(n=>n.remove());
  root.className='modal modal-ubboard-notice';root.innerHTML='<div id="popup-splide" class="splide is-initialized"><div class="popup-footer"><button class="btn-not-show-again" data-not-show-type="2">더 이상 보지 않음</button></div></div>';
 }
 const button=root.querySelector('button');
 if(scenario==='protected')root.insertAdjacentHTML('beforeend','<form><input type="password"></form>');
 if(scenario==='disabled')button.disabled=true;
 if(scenario==='hidden')root.style.display='none';
 document.body.append(root);popupState.created++;
 const bind=()=>button.onclick=()=>{
  popupState.clicks++;
  if(scenario==='failure'&&popupState.clicks===1)return;
  popupState.closed++;
  if(scenario==='reuse'&&popupState.closed===1){root.style.display='none';if(site==='lms')root.querySelector('#popup-splide').style.display='none';setTimeout(()=>{root.style.display='block';if(site==='lms')root.querySelector('#popup-splide').style.display='block'},1800)}
  else root.remove();
 };
 setTimeout(bind,scenario==='binding'?1100:50);
 if(scenario==='disabled')setTimeout(()=>button.disabled=false,800);
 if(scenario==='hidden')setTimeout(()=>root.style.display='block',800);
};
if(location.pathname!=='/seed'){
 setTimeout(addFixtureNotice,scenario==='late'?13050:50);
 if(scenario==='multiple'){setTimeout(addFixtureNotice,250);setTimeout(addFixtureNotice,600)}
}
</script></body></html>'''


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        data = PAGE.encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_):
        pass


class SitePopupTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = TemporaryDirectory()
        from pathlib import Path
        base = Path(cls.temp.name)
        ext = base / 'extension'
        make_extension(ext)
        baseline = os.environ.get('POPUP_BASELINE')
        source = subprocess.check_output(['git', 'show', baseline + ':content.js'], cwd=ROOT).decode() if baseline else (ROOT / 'content.js').read_text(encoding='utf-8')
        source = source.replace('onestop.pusan.ac.kr', '127.0.0.1').replace('login.pusan.ac.kr', 'support.invalid')
        source = source.replace('host.includes("bbits.ac.kr")', 'host.includes("localhost")')
        source = source.replace("location.hostname === 'lms.bbits.ac.kr'", "location.hostname === 'localhost'")
        (ext / 'content.js').write_text(source, encoding='utf-8')
        (ext / 'settings.js').write_text('''
const fixtureReady = new Promise(resolve=>{
 if(location.pathname!=='/seed'){resolve();return}
 const on=new URLSearchParams(location.search).get('on')==='1';
 chrome.storage.local.set({hjsToggle:false,bbitsToggle:false,popupToggle:false,
 platoCalendarToggle:false,bbitsCalendarToggle:false,hjsPopupClose:on,bbitsPopupClose:on},()=>{document.documentElement.dataset.seeded='1';resolve()});
});
const originalGet=chrome.storage.local.get.bind(chrome.storage.local);
chrome.storage.local.get=(keys,callback)=>fixtureReady.then(()=>originalGet(keys,callback));
window.addEventListener('fixture-setting',e=>chrome.storage.local.set({hjsPopupClose:e.detail,bbitsPopupClose:e.detail}));
''', encoding='utf-8')
        manifest = json.loads((ext / 'manifest.json').read_text(encoding='utf-8'))
        manifest.pop('background',None)
        manifest['host_permissions'] = ['http://127.0.0.1/*', 'http://localhost/*']
        manifest['content_scripts'] = [{'matches':manifest['host_permissions'],
            'js':['settings.js','notice.js','content.js'], 'run_at':'document_end','all_frames':True}]
        (ext / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        cls.thread = Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.driver = launch_chrome(ext, base / 'profile')
        cls.wait = WebDriverWait(cls.driver, 20)

    @classmethod
    def tearDownClass(cls):
        cls.driver.quit()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)
        cls.temp.cleanup()

    def open(self, site, scenario, enabled=True):
        host = '127.0.0.1' if site == 'onestop' else 'localhost'
        origin = f'http://{host}:{self.server.server_port}'
        self.driver.get(origin + '/seed?on=' + str(int(enabled)))
        self.wait.until(lambda d:d.execute_script("return document.documentElement.dataset.seeded==='1'"))
        path = '/my/' if site == 'lms' else '/portal'
        self.driver.get(origin + path + '?scenario=' + scenario)

    def state(self):
        return self.driver.execute_script('return popupState')

    def test_01_public_notice_closes_and_important_controls_survive(self):
        for site in ('onestop','bbits','lms'):
            with self.subTest(site=site):
                self.open(site,'normal')
                self.wait.until(lambda _:self.state()['closed']==1)
                self.assertEqual(self.state()['protectedClicks'],0)
                self.assertEqual(len(self.driver.find_elements('id','important-backdrop')),1)

    def test_late_binding_hidden_disabled_failure_and_multiple(self):
        for site in ('onestop','bbits','lms'):
            for scenario in ('binding','hidden','disabled','failure','multiple'):
                with self.subTest(site=site,scenario=scenario):
                    self.open(site,scenario)
                    self.wait.until(lambda _:self.state()['closed']==(3 if scenario=='multiple' else 1))
                    self.assertEqual(self.state()['protectedClicks'],0)
                    self.assertLessEqual(self.state()['clicks'],4)

    def test_same_node_reopened_is_not_permanently_handled(self):
        for site in ('onestop','bbits','lms'):
            with self.subTest(site=site):
                self.open(site,'reuse')
                self.wait.until(lambda _:self.state()['closed']==2)

    def test_off_on_off_and_protected_forms(self):
        for site in ('onestop','bbits','lms'):
            with self.subTest(site=site):
                self.open(site,'normal',False)
                self.wait.until(lambda _:self.state()['created']==1)
                self.driver.execute_async_script('setTimeout(arguments[0],2200)')
                self.assertEqual(self.state()['clicks'],0)
                self.driver.execute_script("window.dispatchEvent(new CustomEvent('fixture-setting',{detail:true}))")
                self.wait.until(lambda _:self.state()['closed']==1)
                self.driver.execute_script("window.dispatchEvent(new CustomEvent('fixture-setting',{detail:false}));addFixtureNotice()")
                self.driver.execute_async_script('setTimeout(arguments[0],2200)')
                self.assertEqual(self.state()['closed'],1)
                self.open(site,'protected')
                self.wait.until(lambda _:self.state()['created']==1)
                self.driver.execute_async_script('setTimeout(arguments[0],2200)')
                self.assertEqual(self.state()['clicks'],0)

    def test_notice_after_12_seconds_and_page_reload(self):
        for site in ('onestop','bbits'):
            with self.subTest(site=site):
                self.open(site,'late')
                self.wait.until(lambda _:self.state()['closed']==1)
                self.driver.refresh()
                self.wait.until(lambda _:self.state()['closed']==1)

    def test_notices_in_same_origin_frames_are_independent(self):
        for site in ('onestop','bbits'):
            with self.subTest(site=site):
                self.open(site,'normal')
                self.wait.until(lambda _:self.state()['closed']==1)
                self.driver.execute_script("const f=document.createElement('iframe');f.src=location.origin+'/portal?scenario=binding';document.body.append(f)")
                frame=self.driver.find_element('tag name','iframe')
                self.driver.switch_to.frame(frame)
                self.wait.until(lambda _:self.state()['closed']==1)
                self.assertEqual(self.state()['protectedClicks'],0)
                self.driver.switch_to.default_content()
                self.assertEqual(self.state()['closed'],1)

    def test_frozen_page_resumes_popup_processing(self):
        for site in ('onestop','bbits'):
            with self.subTest(site=site):
                self.open(site,'normal',False)
                self.wait.until(lambda _:self.state()['created']==1)
                self.driver.execute_cdp_cmd('Page.setWebLifecycleState',{'state':'frozen'})
                self.driver.execute_cdp_cmd('Page.setWebLifecycleState',{'state':'active'})
                self.driver.execute_script("window.dispatchEvent(new CustomEvent('fixture-setting',{detail:true}));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))")
                self.wait.until(lambda _:self.state()['closed']==1)


if __name__ == '__main__':
    unittest.main()
