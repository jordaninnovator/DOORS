const $=i=>document.getElementById(i),esc=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';'),base=location.pathname;
let v,change=false,note='';
const down=()=>{throw new Error(['localhost','127.0.0.1'].includes(location.hostname)?'Doors is not running. In Terminal, run npm start, then try again.':'Cannot reach Doors. Check your internet connection and try again.')};
async function post(p,b={}){const r=await fetch(base+p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}).catch(down),j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'Something went wrong. Please try again.');return j}
function draw(){const place=`${v.prop?esc(v.prop)+'<br>':''}${esc(v.month)} rent`,who=`<p class="small">Questions? Contact ${esc(v.landlord)} at ${esc(v.email)}.</p>`,off='<button class="link" data-a="off">Turn off autopay</button>';
 const err=note||v.error?`<p class="err" role="alert">${esc(note||v.error)}</p>`:'',test=v.test&&v.online?'<p class="tag small">Test mode. No real money moves.</p>':'';let h;
 if(v.status==='paid')h=`<h2>Rent is paid</h2><p class="big">${v.amount}</p><p>${place}. Thank you.</p>${v.autopay?`<p>Autopay is on with ${esc(v.method.label)}. Your next payment is ${v.next} 28.</p>${off}`:''}`;
 else if(v.status==='processing')h=`<h2>Payment is on its way</h2><p class="big">${v.amount}</p><p>${place}</p><p>Bank payments can take up to 4 business days. You do not need to do anything else.</p>${v.autopay?`<p>Autopay is on. Your next payment is ${v.next} 28.</p>${off}`:''}`;
 else if(!v.online)h=`<h2>Rent is due</h2><p class="big">${v.rent}</p><p>${place}</p><p>Pay your landlord the way you usually do.</p>`;
 else if(!v.method||change)h=`<h2>${change?'Change how you pay':'Rent is due'}</h2>${change?'':`<p class="big">${v.rent}</p><p>${place}</p>`}${err}${v.verifying?'<p class="tag">Your bank account needs one more step. In 1 to 2 business days, Stripe will email you a link to confirm two small deposits. Then come back here to pay.</p>':''}
  <h3>How will you pay?</h3><form id="ways"><label class="way bank"><input type="radio" name="w" value="bank" checked><span><b>Bank account (ACH)</b><span class="small">Recommended. Nothing is added.</span></span></label><p class="small">Or use a card</p>
  <label class="way"><input type="radio" name="w" value="card"><span><b>Debit or credit card</b><span class="small">${v.percent?`${v.percent}% is added to Credit Card payments. Nothing is added to Debit Card payments.`:'Nothing is added.'}</span></span></label><button class="btn go">Continue</button></form>${change?'<button class="link" data-a="keep">Go back</button>':''}<p class="small">Stripe handles your bank and card details. Doors and your landlord never see the full numbers.</p>`;
 else h=`<h2>Rent is due</h2><p class="big">${v.total}</p><p>${place}${v.fee?`<br><span class="small">${v.rent} rent + ${v.fee} credit card fee</span>`:''}</p>${err}<button class="btn go" data-a="pay">Click to pay</button>
  ${v.autopay?`<p>Autopay is on.</p>${off}`:'<label class="auto"><input type="checkbox" id="ap">Pay Automatically Every Month</label>'}<p>Paying with ${esc(v.method.label)}. <button class="link" data-a="change">Change</button></p>`;
 $('m').innerHTML=test+h+who}
const load=async s=>{v=await post('/state',s?{s}:{});draw()};
async function run(el,f){if(el)el.disabled=true;note='';try{const r=await f();if(r?.url){location.href=r.url;return}if(r?.error)note=r.error;await load()}catch(e){note=e.message;try{await load()}catch{$('m').innerHTML=`<h2>Something went wrong</h2><p>${esc(e.message)}</p>`}}}
$('m').addEventListener('submit',e=>{e.preventDefault();run(e.submitter,()=>post('/setup',{kind:new FormData(e.target).get('w')}))});
$('m').addEventListener('click',e=>{const a=e.target.dataset.a;if(a==='change'||a==='keep'){change=a==='change';note='';draw()}if(a==='pay')run(e.target,()=>post('/pay',{expect:v.expect}));if(a==='off')run(e.target,()=>post('/autopay',{on:false}))});
$('m').addEventListener('change',e=>{if(e.target.id!=='ap'||!e.target.checked)return;const [q,rest]=v.consent.split(/(?<=\?) /),d=$('dlg');
 d.innerHTML=`<h2>${esc(q)}</h2><p>${esc(rest)}</p><p>${v.total} is charged now for ${esc(v.month)}, then on the 28th of each month. If the amount ever changes, we will ask you again.</p><div class="acts"><button class="btn" data-d="no">No, go back</button><button class="btn go" data-d="yes">Yes, I consent</button></div>`;d.showModal()});
$('dlg').addEventListener('click',e=>{const a=e.target.dataset.d;if(!a)return;if(a==='no')$('ap').checked=false;$('dlg').close(a)});
$('dlg').addEventListener('close',()=>{if($('dlg').returnValue==='yes')run($('ap'),()=>post('/autopay',{on:true,expect:v.expect}));else if($('ap'))$('ap').checked=false;$('dlg').returnValue=''});
const s=new URLSearchParams(location.search).get('s');if(location.search)history.replaceState(null,'',base);
load(s).catch(e=>{$('m').innerHTML=`<h2>Link not found</h2><p>${esc(e.message)}</p>`});
