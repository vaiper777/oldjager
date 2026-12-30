import express from "express";import cors from "cors";import admin from "firebase-admin";import nodemailer from "nodemailer";import QRCode from "qrcode";import sharp from "sharp";
const E=process.env;
admin.initializeApp({credential:admin.credential.cert(JSON.parse(E.FIREBASE_SERVICE_ACCOUNT))});
const db=admin.firestore(),app=express();app.use(express.json(),cors({origin:E.SITE_ORIGIN}));
const mail=nodemailer.createTransport({service:"gmail",auth:{user:E.GMAIL_USER,pass:E.GMAIL_APP_PASSWORD}});
const mp=async(path,body)=>{const r=await fetch("https://api.mercadopago.com"+path,{method:body?"POST":"GET",headers:{Authorization:"Bearer "+E.MP_ACCESS_TOKEN,"Content-Type":"application/json"},body:body&&JSON.stringify(body)});if(!r.ok)throw new Error("MP "+r.status+" "+await r.text());return r.json()};

const leerStock=async(t,id)=>{const ref=db.collection("stock").doc(id);let s=(await t.get(ref)).data();
if(!s){const q=await t.get(db.collection("ordenes").where("eventoId","==",id));s={vendidas:q.docs.map(d=>d.data()).filter(o=>o.estado!=="pendiente"&&!o.invitacion).reduce((a,o)=>a+o.cantidad,0)}}
const reservas=Object.fromEntries(Object.entries(s.reservas||{}).filter(([,r])=>r.hasta>Date.now()));return{ref,vendidas:s.vendidas||0,reservas}};

app.post("/comprar",async(req,res)=>{try{
const{eventoId,nombre,email,cantidad,telefono}=req.body,n=Number(cantidad);
if(!eventoId||!nombre||!/^\S+@\S+\.\S+$/.test(email||"")||!Number.isInteger(n)||n<1||n>20)return res.status(400).json({error:"Datos inválidos"});
const ev=(await db.collection("eventos").doc(String(eventoId)).get()).data();
const limite=new Date(Date.now()-9*36e5).toISOString().slice(0,10);
if(!ev||!(ev.precio>0)||ev.fecha<limite)return res.status(400).json({error:"Este evento no está a la venta"});
const ref=db.collection("ordenes").doc();
const rk=crypto.randomUUID(),hasta=Date.now()+15*6e4;
const libres=await db.runTransaction(async t=>{const cupo=(await t.get(db.collection("eventos").doc(eventoId))).data()?.cupo||0;const s=await leerStock(t,eventoId);
const mias=(await t.get(db.collection("ordenes").where("eventoId","==",eventoId))).docs.map(d=>d.data()).filter(o=>!o.invitacion&&o.email.toLowerCase()===email.toLowerCase()&&(o.estado!=="pendiente"||o.creado>Date.now()-15*6e4)).reduce((a,o)=>a+o.cantidad,0);
if(mias+n>20)return -1;
const l=cupo-s.vendidas-Object.values(s.reservas).reduce((a,r)=>a+r.n,0);if(n>l)return Math.max(0,l);
s.reservas[rk]={n,hasta};t.set(s.ref,{vendidas:s.vendidas,reservas:s.reservas});t.set(ref,{rk,eventoId,titulo:ev.titulo,fecha:ev.fecha,nombre:String(nombre).slice(0,80),email,telefono:String(telefono||"").slice(0,30),cantidad:n,total:ev.precio*n,estado:"pendiente",creado:Date.now()});return null});
if(libres!==null)return res.status(409).json({error:libres<0?"Máximo 20 entradas por persona para cada evento (incluye pagos pendientes de los últimos 15 minutos)":libres?`Solo quedan ${libres} entradas`:"Entradas agotadas"});
const p=await mp("/checkout/preferences",{items:[{title:"Entrada: "+ev.titulo,quantity:n,unit_price:ev.precio,currency_id:"ARS"}],payer:{email},external_reference:ref.id,notification_url:E.BASE_URL+"/webhook",back_urls:{success:E.SITE_URL,failure:E.SITE_URL,pending:E.SITE_URL},auto_return:"approved",binary_mode:true,expires:true,expiration_date_to:new Date(hasta).toISOString().replace("Z","+00:00")});
res.json({url:p.init_point});
}catch(e){console.error(e);res.status(500).json({error:"No se pudo iniciar el pago"})}});

async function imagenQR(id){const qr=await QRCode.toBuffer(id,{width:440,margin:2});
const logo=await sharp("logo.png").resize({width:520}).toBuffer(),alto=(await sharp(logo).metadata()).height;
return sharp({create:{width:600,height:alto+530,channels:4,background:"#0b0805"}}).composite([{input:logo,top:30,left:40},{input:qr,top:alto+60,left:80}]).png().toBuffer()}

app.post("/webhook",async(req,res)=>{try{
const id=req.query["data.id"]||req.body?.data?.id;
if((req.query.type||req.body?.type)!=="payment"||!/^\d+$/.test(String(id)))return res.sendStatus(200);
const pago=await mp("/v1/payments/"+id);
console.log("Pago",id,pago.status);
if(pago.status!=="approved"||!pago.external_reference)return res.sendStatus(200);
const ref=db.collection("ordenes").doc(pago.external_reference);
const o=await db.runTransaction(async t=>{const d=(await t.get(ref)).data();
if(!d||d.estado==="enviada"||pago.currency_id!=="ARS"||pago.transaction_amount<d.total)return null;
if(d.bloqueo>Date.now()-12e4)throw new Error("En proceso");
const s=d.estado==="pendiente"?await leerStock(t,d.eventoId):null;
const ids=Array.from({length:d.cantidad},(_,i)=>ref.id+"-"+(i+1));
if(d.estado==="pendiente")ids.forEach(x=>t.set(db.collection("entradas").doc(x),{eventoId:d.eventoId,titulo:d.titulo,fecha:d.fecha,nombre:d.nombre,usada:false}));
if(s){delete s.reservas[d.rk];t.set(s.ref,{vendidas:s.vendidas+d.cantidad,reservas:s.reservas})}
t.update(ref,{estado:"pagada",pagoId:String(id),bloqueo:Date.now()});return{...d,ids}});
if(!o)return res.sendStatus(200);
try{const files=await Promise.all(o.ids.map(async(x,i)=>({filename:`entrada-${i+1}.png`,content:await imagenQR(x),cid:"qr"+i})));
await mail.sendMail({from:`"Oldjager Street Bar" <${E.GMAIL_USER}>`,to:o.email,subject:"Tus entradas: "+o.titulo,
text:`Tus entradas para ${o.titulo} (${o.fecha}). Mostrá cada QR en la puerta.`,
html:`<p>¡Gracias por tu compra! Mostrá cada QR en la puerta. Evento del ${o.fecha}.</p>`+files.map(f=>`<img src="cid:${f.cid}" width="300" alt="Entrada con QR"><br>`).join(""),attachments:files});
console.log("Entradas enviadas, orden",ref.id);await ref.update({estado:"enviada",bloqueo:0});
await mail.sendMail({from:E.GMAIL_USER,to:E.AVISO_EMAIL||E.GMAIL_USER,subject:`Nueva venta: ${o.cantidad} entrada(s) para ${o.titulo}`,text:`Compró: ${o.nombre}\nEmail: ${o.email}\nTeléfono: ${o.telefono||"no informado"}\nEvento: ${o.titulo} (${o.fecha})\nCantidad: ${o.cantidad}\nTotal: $${o.total}`}).catch(x=>console.error("Aviso no enviado",x.message))}catch(e){await ref.update({bloqueo:0});throw e}
res.sendStatus(200)}catch(e){console.error(e);res.sendStatus(500)}});
const soloAdmin=async(req,res,next)=>{try{const t=await admin.auth().verifyIdToken((req.headers.authorization||"").replace("Bearer ",""));if(t.uid!==(E.ADMIN_UID||"2Y1eQp9ovxew4ilhAmgDs4Bt1IQ2"))throw 0;next()}catch{res.status(403).json({error:"Solo el administrador puede hacer esto"})}};
async function enviarInvitacion(ref,o){const files=await Promise.all(Array.from({length:o.cantidad},async(_,i)=>({filename:`invitacion-${i+1}.png`,content:await imagenQR(ref.id+"-"+(i+1)),cid:"qr"+i})));
await mail.sendMail({from:`"Oldjager Street Bar" <${E.GMAIL_USER}>`,to:o.email,subject:"Tu invitación: "+o.titulo,text:`Estás invitado a ${o.titulo} (${o.fecha}). Mostrá el QR en la puerta.`,
html:`<p>¡Estás invitado! Mostrá cada QR en la puerta. Evento del ${o.fecha}.</p>`+files.map(f=>`<img src="cid:${f.cid}" width="300" alt="Invitación con QR"><br>`).join(""),attachments:files});
await ref.update({estado:"enviada"})}
app.get("/invitaciones",soloAdmin,async(req,res)=>{try{const q=await db.collection("ordenes").where("invitacion","==",true).get();
res.json(q.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>b.creado-a.creado))}catch(e){console.error(e);res.status(500).json({error:"No se pudo cargar el listado"})}});
app.post("/invitar",soloAdmin,async(req,res)=>{try{const{eventoId,nombre,email,cantidad}=req.body,n=Number(cantidad);
if(!eventoId||!nombre||!/^\S+@\S+\.\S+$/.test(email||"")||!Number.isInteger(n)||n<1||n>20)return res.status(400).json({error:"Datos inválidos"});
const ev=(await db.collection("eventos").doc(String(eventoId)).get()).data();if(!ev)return res.status(400).json({error:"El evento no existe"});
const ref=db.collection("ordenes").doc(),o={invitacion:true,eventoId,titulo:ev.titulo,fecha:ev.fecha,nombre:String(nombre).slice(0,80),email,cantidad:n,total:0,estado:"creada",creado:Date.now()},b=db.batch();
b.set(ref,o);for(let i=1;i<=n;i++)b.create(db.collection("entradas").doc(ref.id+"-"+i),{eventoId,titulo:o.titulo,fecha:o.fecha,nombre:o.nombre,invitacion:true,usada:false});await b.commit();
try{await enviarInvitacion(ref,o)}catch(e){console.error(e);return res.status(502).json({error:"Se creó, pero el email falló. Usá Reenviar."})}
res.json({ok:true})}catch(e){console.error(e);res.status(500).json({error:"No se pudo crear la invitación"})}});
app.post("/reenviar",soloAdmin,async(req,res)=>{try{const ref=db.collection("ordenes").doc(String(req.body.id)),o=(await ref.get()).data();
if(!o?.invitacion)return res.status(404).json({error:"No existe"});await enviarInvitacion(ref,o);res.json({ok:true})}catch(e){console.error(e);res.status(500).json({error:"No se pudo reenviar"})}});
app.post("/borrar",soloAdmin,async(req,res)=>{try{const{id,todas}=req.body;
const docs=todas===true?(await db.collection("ordenes").where("invitacion","==",true).get()).docs:[await db.collection("ordenes").doc(String(id)).get()];
for(const d of docs){const o=d.data();if(!o?.invitacion)continue;const b=db.batch();for(let i=1;i<=o.cantidad;i++)b.delete(db.collection("entradas").doc(d.id+"-"+i));b.delete(d.ref);await b.commit()}
res.json({ok:true})}catch(e){console.error(e);res.status(500).json({error:"No se pudo borrar"})}});
app.get("/",(q,r)=>r.send("ok"));app.listen(E.PORT||3000);
