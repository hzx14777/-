const { chromium } = require('playwright');
const BASE='http://127.0.0.1';
(async()=>{
 const b=await chromium.launch({headless:true});
 const p=await (await b.newContext({viewport:{width:1440,height:900}})).newPage();
 const errs=[]; p.on('pageerror',e=>errs.push('pageerror: '+e.message));
 p.on('console',m=>{ if(m.type()==='error') errs.push('console: '+m.text()); });
 await p.goto(BASE+'/yj/login');
 await p.locator('#gh-acc').fill('管理员'); await p.locator('#gh-pwd').fill('123456');
 await p.locator('button.gh-signin').click(); await p.waitForURL(/hall/);
 await p.goto(BASE+'/yj/accounts/import'); await p.waitForTimeout(2500);
 console.log('URL:', p.url());
 console.log('BUTTONS:', await p.locator('button').allInnerTexts());
 console.log('TEXT:', (await p.locator('body').innerText()).replace(/\s+/g,' ').slice(0,300));
 console.log('ERRS:', errs.slice(0,5));
 await p.screenshot({path:'debug.png', fullPage:true});
 await b.close();
})();
