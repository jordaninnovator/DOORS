const $=i=>document.getElementById(i),esc=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const day=d=>new Date(d).toLocaleDateString('en-US',{month:'long',day:'numeric',year:'numeric'}),PRICE={month:'$9.99 a month',year:'$79 a year'};
const store={get:()=>{try{return sessionStorage.getItem('plan')}catch{}},set:v=>{try{v?sessionStorage.setItem('plan',v):sessionStorage.removeItem('plan')}catch{}}};
let v,note='';
async function api(p,b){const r=await fetch(p,b?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}:{}).catch(()=>{throw new Error('Cannot reach Doors. Check your internet connection and try again.')}),j=await r.json().catch(()=>({}));if(r.status===401){location.href='/login';throw new Error('Please sign in.')}if(!r.ok)throw new Error(j.error||'Something went wrong. Please try again.');return j}
const err=()=>note?`<p class="err" role="alert">${esc(note)}</p>`:'',test=()=>v.enabled&&v.test?'<p class="tag small">Test mode. No real money moves.</p>':'';
function offer(){const t=!v.signedIn||v.trial,again=v.signedIn&&!v.trial,pick=store.get(),card=(k,name,price,per,extra,terms)=>`<section class="plan${pick===k?' picked':''}"><h2>${name}</h2><p class="cost"><b>${price}</b> ${per}</p><p class="save">${extra}</p><button class="btn go" data-a="${k}">${t?'Start my free 45 days':'Subscribe'}</button><p class="small">${terms}</p></section>`,
  term=p=>t?`Card needed to start. You pay nothing for 45 days, then ${p} until you cancel.`:`${p}, starting today, until you cancel.`;
 return `${test()}${again?'<h2 class="big">Welcome back to Doors</h2><p class="lead">Your account is paused and your records are safe. Pick a plan to pick up where you left off.</p>':`<h2 class="big">Try DOORS free for 45 days with no strings attached.</h2><p class="lead">Don't love it on day 44? Cancel it, and you won't be charged!</p>`}${err()}
 <div class="two">${card('month','Monthly','$9.99','a month','Pay as you go',term('$9.99 a month'))}${card('year','Yearly','$79','a year','Save $40 a year',term('$79 a year'))}</div>
 <ul class="gets"><li>Every tenant, lease and rent payment in one grid</li><li>Rent emails on the 28th, with a button to pay online</li><li>Loans, repairs, expenses and a yearly profit and loss</li><li>Tenants use Doors free</li></ul>
 <p class="small">By starting, you agree to our <a href="/terms">Terms</a>, including automatic renewal. Cancel any time on this page. We email you 7 days before your free trial ends.</p>`}
function mine(){const t=v.status==='trialing';
 if(v.free||!v.enabled)return `<h2 class="big">Your Doors account is free</h2><p class="lead">There is nothing to pay.</p><p><a class="btn go" href="/">Open Doors</a></p>`;
 return `${test()}<h2 class="big">${v.ends?'Your subscription is canceled':v.status==='past_due'?'Your last payment did not go through':t?'Your free trial is on':'You are subscribed'}</h2>
 <p class="lead">${v.ends?`You will not be charged again. You can use Doors until ${day(v.until)}.`:v.status==='past_due'?'Update your card within 14 days of the failed payment to keep using Doors.':t?`You pay nothing until ${day(v.until)}. Then it is ${PRICE[v.plan]}.`:`${PRICE[v.plan]}. Your next payment is ${day(v.until)}.`}</p>${err()}
 <div class="acts2"><a class="btn go" href="/">Open Doors</a><button class="btn" data-a="portal">Update card or see receipts</button>${v.ends?'<button class="btn" data-a="keep">Keep my subscription</button>':'<button class="btn" data-a="cancel">Cancel subscription</button>'}</div>`}
function draw(){$('m').innerHTML=v.signedIn&&v.confirm?`<h2 class="big">Confirm your email</h2><p class="lead">We sent a link to ${esc(v.email)}. Open it, then come back here.</p><button class="btn go" data-a="again">Send the link again</button>${err()}`:v.signedIn&&v.open?mine():offer();
 $('nav').hidden=false;$('nav').textContent=v.signedIn?'Sign out':'Sign in';
 $('under').innerHTML=v.signedIn&&!v.open?`<p class="small">Signed in as ${esc(v.email)}. <a class="link" href="/api/export">Download my records</a> <button class="link" id="del">Delete my account</button></p><form id="bye" hidden><p>This permanently deletes your records from Doors. It cannot be undone.</p><label for="pw">Your Doors password</label> <input id="pw" class="pick" type="password" autocomplete="current-password" required> <button class="btn">Delete forever</button><p id="byemsg" role="alert"></p></form>`:''}
async function load(done){v=await api('/api/billing'+(done?'?done=1':''));draw()}
$('m').onclick=async e=>{const b=e.target.closest('button'),a=b?.dataset.a;if(!a)return;note='';
 if(!v.signedIn){store.set(a);location.href='/login#signup';return}
 b.disabled=true;try{if(a==='month'||a==='year'){const u=(await api('/api/billing/start',{plan:a})).url;store.set();location.href=u;return}
  if(a==='portal'){location.href=(await api('/api/billing/portal',{})).url;return}
  if(a==='again'){await api('/api/resend-verify',{});note='Sent. Check your inbox.'}else await api('/api/billing/cancel',{on:a==='cancel'});await load()}catch(x){note=x.message;await load().catch(draw)}};
$('nav').onclick=async()=>{if(v.signedIn)await api('/api/logout',{}).catch(()=>{});location.href='/login'};
$('under').onclick=e=>{if(e.target.id==='del')$('bye').hidden=false};
$('under').onsubmit=async e=>{e.preventDefault();const b=e.submitter;b.disabled=true;try{await api('/api/delete-account',{password:$('pw').value});location.href='/login'}catch(x){$('byemsg').textContent=x.message;b.disabled=false}};
const done=new URLSearchParams(location.search).get('done')==='1';if(location.search)history.replaceState(null,'','/subscribe');
(async()=>{await load(done);for(let i=0;done&&!v.open&&i<4;i++){await new Promise(r=>setTimeout(r,2500));await load(true)}})().catch(e=>{$('m').innerHTML=`<h2>Something went wrong</h2><p>${esc(e.message)}</p>`});
addEventListener('pageshow',e=>{if(e.persisted)load().catch(()=>{})});
