(function(){
var shop=document.getElementById('v-shop');if(!shop)return;
var card=document.createElement('div');card.id='frCard';
card.innerHTML='<div><b>Davlatjon franshizasi</b>Mandarin Nasiya do‘konini o‘z shahringizda oching.</div><button type="button">Ariza berish</button>';
shop.insertBefore(card,shop.firstChild);
card.querySelector('button').onclick=function(){
 var o=document.createElement('div');o.className='ov';
 o.innerHTML='<div class="sh"><h2>Franshiza uchun ariza</h2><p class="muted">Shartlarni siz bilan bog‘lanib tushuntiramiz. Yuborish orqali ma’lumotlaringizdan shu maqsadda foydalanishga rozilik bildirasiz.</p><label>Ismingiz<input name="name" maxlength="80"></label><label>Telefon<input name="phone" type="tel" placeholder="+998 90 123 45 67"></label><label>Shahar yoki tuman<input name="city" maxlength="80"></label><label>Izoh<textarea name="note" maxlength="500"></textarea></label><p class="muted" role="status"></p><div class="row"><button type="button" class="sec">Yopish</button><button type="button">Ariza yuborish</button></div></div>';
 document.body.appendChild(o);
 var b=o.querySelectorAll('button'),st=o.querySelector('[role=status]');
 b[0].onclick=function(){o.remove()};
 b[1].onclick=async function(){
  var d={};o.querySelectorAll('[name]').forEach(function(i){d[i.name]=i.value});
  b[1].disabled=true;
  try{var r=await fetch('/api/franchise',{method:'POST',headers:{'Content-Type':'application/json','X-Telegram-Init-Data':(window.Telegram&&Telegram.WebApp.initData)||''},body:JSON.stringify(d)});
   var j=await r.json();if(!r.ok)throw new Error(j.error);st.textContent='Ariza yuborildi.';
  }catch(e){st.textContent=e.message;b[1].disabled=false}
 };
};
})();
(function(){
var menu=document.getElementById('aMenu');if(!menu)return;
var btn=document.createElement('button');btn.type='button';btn.textContent='🤝 Franshiza arizalari';btn.style.cssText='width:100%;margin-top:10px';
menu.appendChild(btn);
btn.onclick=async function(){
 var o=document.createElement('div');o.className='ov';
 o.innerHTML='<div class="sh"><h2>Franshiza arizalari</h2><div>Yuklanmoqda…</div><button type="button" class="sec">Yopish</button></div>';
 document.body.appendChild(o);o.querySelector('button').onclick=function(){o.remove()};
 var box=o.querySelector('h2').nextSibling;
 try{var t=sessionStorage.getItem('mandarinAdminToken')||'';
  var r=await fetch('/api/admin/franchise',{headers:{'X-Telegram-Init-Data':(window.Telegram&&Telegram.WebApp.initData)||'',Authorization:'Bearer '+t}});
  var j=await r.json();if(!r.ok)throw new Error(j.error);
  box.textContent=j.length?'':'Hozircha ariza yo‘q.';
  j.forEach(function(x){var d=document.createElement('div');d.className='card';d.style.whiteSpace='pre-wrap';d.textContent=[x.name,x.phone,x.city,x.note,x.created_at+' UTC'].filter(Boolean).join('\n');box.appendChild(d)});
 }catch(e){box.textContent=e.message}
};
})();
