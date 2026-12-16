"""Run from any directory. Requires playwright and a chromium executable.
Usage python verification/check_study.py /path/to/chromium
"""
from pathlib import Path
from playwright.sync_api import sync_playwright
import sys,hashlib,re,base64,importlib.metadata,tempfile
path=Path(__file__).resolve().parents[1]/'Study.html'
print('Study.html sha256',hashlib.sha256(path.read_bytes()).hexdigest())
doc=path.read_text(encoding='utf-8')
for tag in ('script','style'):
    b=re.search('<'+tag+'>(.*?)</'+tag+'>',doc,re.S)[1].encode()
    assert "sha256-"+base64.b64encode(hashlib.sha256(b).digest()).decode() in doc
print('PASS script + style hashes')
with sync_playwright() as pw:
    opts={'executable_path':sys.argv[1]} if len(sys.argv)>1 else {}
    browser=pw.chromium.launch(**opts)
    print('Playwright',importlib.metadata.version('playwright'),'Chromium',browser.version)
    errors=[]; network=[]
    def newpage(js):
        page=browser.new_page(java_script_enabled=js,offline=True)
        page.on('pageerror',lambda err:errors.append(str(err)))
        page.on('console',lambda msg:errors.append(msg.text) if msg.type=='error' else None)
        page.on('request',lambda r:network.append(r.url) if r.url.startswith(('http:','https:','ws:','wss:')) else None)
        page.goto(path.as_uri())
        return page
    p=newpage(True)
    for width in [320,375,720,910,911,1024,1155,1231,1280,1400,1728]:
        p.set_viewport_size({'width':width,'height':870})
        assert p.evaluate('document.documentElement.scrollWidth <= innerWidth'),width
        assert p.evaluate("Array.from(document.querySelectorAll('.matrix,.nums,.lab,.folds,.top,.hero')).every(n=>n.scrollWidth<=n.clientWidth+1)"),width
    print('PASS widths 320,375,720,910,911,1024,1155,1231,1280,1400,1728 px')
    for mode,score,seen in [('record','100%','10 / 10'),('group','50%','0 / 2')]:
        p.locator('#'+mode).click()
        for fold in range(5):
            p.locator('#folds button').nth(fold).click()
            assert p.locator('#score').inner_text()==score
            assert seen in p.locator('#overlap').inner_text()
            assert p.locator('.tile').count()==50 and p.locator('.test').count()==10
            active=p.locator('.tile').evaluate_all("cells=>cells.map((cell,i)=>cell.classList.contains('test') ? i:-1).filter(i=>i>=0)")
            assert active==([i*5+fold for i in range(10)] if mode=='record' else list(range(10*fold,10*fold+10)))
    print('PASS strategies × folds, all 50 cells, scores, overlap')
    p.locator('#detail').press('Enter')
    assert p.locator('details[open]').count()==2
    assert p.locator('details.solution[open]').count()==0
    p.locator('#brief').press('Space')
    assert p.locator('details[open]').count()==0
    assert p.evaluate("""Array.from(document.querySelectorAll('a[href^="#"]')).every(a=>document.getElementById(a.hash.slice(1)))""")
    p.locator('a.ref[href="#s1"]').first.click()
    assert p.url.endswith('#s1')
    assert p.locator('a[target=_blank][rel="noopener noreferrer"]').count()==4
    for i,expect in enumerate(['随机波动','选对了','措辞习惯']):
        p.locator('.answer').nth(i).click()
        assert expect in p.locator('#feedback').inner_text()
    print('PASS depth keyboard, anchor links, evidence, 3 transfer responses')
    assert p.locator('#save').is_disabled()
    sample='自拟反例 _2026 <b>数字</b>，在新站点仍成立吗？'
    p.locator('#text').fill(sample)
    with p.expect_download() as down:
        p.locator('#save').click()
    assert down.value.path().read_text(encoding='utf-8').endswith(sample)
    assert p.evaluate('document.querySelector("#text").childElementCount')==0
    pdf=p.pdf(format='A4',print_background=True,margin={k:'16mm' for k in ['top','right','bottom','left']})
    assert pdf.startswith(b'%PDF-') and len(pdf)>10000
    print('PASS notes download as text, print job returned PDF bytes',len(pdf))
    p.goto(path.as_uri()+'?fresh')
    assert not p.locator('#text').input_value()
    p.close()
    nojs=newpage(False)
    assert nojs.locator('noscript').is_visible() and not nojs.locator('#live').is_visible()
    assert nojs.locator('#paper').is_visible() and nojs.locator('#s4').is_visible()
    assert not errors,errors
    assert not network,network
    print('PASS no-JS fallback, no console errors or automatic network requests')
    browser.close()
