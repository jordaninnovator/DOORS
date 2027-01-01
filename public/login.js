'use strict';
const $=i=>document.getElementById(i),token=location.hash.slice(1);
const F={name:['Your name or company','text','organization'],email:['Email','email','email'],password:['Password','password','current-password'],fresh:['Password (10 characters or more)','password','new-password']};
const V={
 login:{sub:'Rent, repairs and profit for your rentals in one place.',f:['email','password'],go:'Sign in',links:[['signup','Create an account'],['forgot','Forgot your password?']]},
 signup:{sub:'Create your account, then pick a plan. Free for 45 days.',f:['name','email','fresh'],go:'Create account',links:[['login','I already have an account']]},
 forgot:{sub:'We will email you a link to choose a new password.',f:['email'],go:'Send link',links:[['login','Back to sign in']]},
 reset:{sub:'Choose a new password.',f:['fresh'],go:'Save and sign in',links:[]},
};
let v;
function show(n,msg='',ok=false){v=n;const x=V[n],email=$('email')?.value||'';$('sub').textContent=x.sub;$('go').textContent=x.go;$('go').disabled=false;
 $('fields').innerHTML=x.f.map(k=>`<label for="${k}">${F[k][0]}</label><input id="${k}" type="${F[k][1]}" autocomplete="${F[k][2]}" required ${k==='fresh'?'minlength="10"':''}>`).join('')+(n==='signup'?'<p class="agree"><input id="agree" type="checkbox" required><label for="agree">I agree to the <a href="/terms" target="_blank">Terms and Conditions</a> and <a href="/privacy" target="_blank">Privacy Policy</a>.</label></p>':'');if($('email'))$('email').value=email;
 $('links').innerHTML=x.links.map(l=>`<button class="link" data-v="${l[0]}">${l[1]}</button> `).join('');say(msg,ok)}
const say=(m,ok)=>{$('msg').textContent=m;$('msg').className=ok?'ok':''};
const down=()=>{throw new Error(['localhost','127.0.0.1'].includes(location.hostname)?'Doors is not running. In Terminal, run npm start, then try again.':'Cannot reach Doors. Check your internet connection and try again.')};
async function post(p,b){const r=await fetch(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}).catch(down),j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'Something went wrong. Please try again.')}
$('links').onclick=e=>e.target.dataset.v&&show(e.target.dataset.v);
$('f').onsubmit=async e=>{e.preventDefault();$('go').disabled=true;say('');const g=i=>$(i)?.value;
 try{await post('/api/'+v,{name:g('name'),email:g('email'),password:g('fresh')??g('password'),token,agree:$('agree')?.checked,tz:Intl.DateTimeFormat().resolvedOptions().timeZone});
  if(v==='forgot')return show('login','If that email has an account, a link is on its way.',true);
  location.replace('/')}catch(x){say(x.message);$('go').disabled=false}};
if(location.pathname==='/reset')show('reset');else show(location.pathname==='/login'&&token==='signup'?'signup':'login');
if(location.pathname==='/verify')post('/api/verify',{token}).then(()=>show('login','Email confirmed. You can go back to Doors.',true),x=>say(x.message));
if(location.pathname!=='/login'&&token)history.replaceState(null,'',location.pathname);
