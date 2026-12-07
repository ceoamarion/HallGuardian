import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import sqlite3 from 'sqlite3';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';

const root = new URL('../', import.meta.url);
const secret = randomBytes(48).toString('hex');

test('server refuses a missing JWT secret before opening its database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-secret-'));
  try {
    const proc = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, JWT_SECRET: '', DB_FILE: join(dir, 'db.sqlite') } });
    let output = ''; proc.stderr.on('data', data => { output += data; });
    assert.notEqual((await once(proc, 'exit'))[0], 0);
    assert.match(output, /JWT_SECRET must/);
    await assert.rejects(readFile(join(dir, 'db.sqlite')), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('HTTP authorization isolates schools and rejects privilege escalation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hg-auth-'));
  const dbFile = join(dir, 'db.sqlite');
  const db = new sqlite3.Database(dbFile);
  const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, err => err ? reject(err) : resolve()));
  const exec = sql => new Promise((resolve, reject) => db.exec(sql, err => err ? reject(err) : resolve()));
  let proc;
  try {
    await exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
    await exec("INSERT INTO schools(id,name,short_code) VALUES(1,'Synthetic A','A'),(2,'Synthetic B','B'); INSERT INTO students(id,school_id,school_id_no,full_name,qr_value,card_uid) VALUES(1,1,'A1','Synthetic A','qa','na'),(2,2,'B1','Synthetic B','qb','nb'); INSERT INTO locations(id,school_id,name,code) VALUES(1,1,'A Room','A'),(2,2,'B Room','B');");
    const hash = await bcrypt.hash('Synthetic-password-123', 4);
    for (const [id, role, school] of [[1,'SCHOOL_ADMIN',1],[2,'TEACHER',1],[3,'SUPER_ADMIN',null]]) {
      await run('INSERT INTO users(id,full_name,email,password_hash,role,school_id) VALUES(?,?,?,?,?,?)',[id,'Synthetic User',`u${id}@example.invalid`,hash,role,school]);
    }
    const reservation = net.createServer(); reservation.listen(0,'127.0.0.1'); await once(reservation,'listening');
    const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
    let output = '';
    proc = spawn(process.execPath,['server.js'],{cwd:root,env:{...process.env,PORT:String(port),JWT_SECRET:secret,DB_FILE:dbFile,NODE_ENV:'production',SUPER_ADMIN_EMAIL:'',SUPER_ADMIN_PASSWORD:''}});
    proc.stdout.on('data',data => {output += data;}); proc.stderr.on('data',data => {output += data;});
    const request = (path, user, method='GET', body) => fetch(`http://127.0.0.1:${port}${path}`,{method,headers:{'Content-Type':'application/json',...(user ? {Authorization:`Bearer ${jwt.sign({userId:user,role:'SUPER_ADMIN',schoolId:2},secret)}`} : {})},body:body ? JSON.stringify(body) : undefined});
    for(let i=0;i<100;i++){try{if((await request('/api/health')).ok)break;}catch{} await new Promise(resolve=>setTimeout(resolve,50));}
    await t.test('anonymous signup is rejected',async()=>assert.equal((await request('/api/auth/register',null,'POST',{email:'attack@example.invalid',password:'Synthetic-password',role:'SUPER_ADMIN'})).status,401));
    await t.test('school admin cannot create privileged accounts',async()=>assert.equal((await request('/api/auth/register',1,'POST',{})).status,403));
    await t.test('even owner cannot use registration for SUPER_ADMIN',async()=>assert.equal((await request('/api/auth/register',3,'POST',{email:'new@example.invalid',password:'Synthetic-password',role:'SUPER_ADMIN',schoolId:1})).status,400));
    await t.test('school admin role works and stale forged role claims are ignored',async()=>assert.equal((await request('/api/students',1)).status,200));
    await t.test('teacher cannot write student records',async()=>assert.equal((await request('/api/students',2,'POST',{})).status,403));
    await t.test('cross-school routes denied',async()=>{for(const route of ['current-out','pass-history','roster'])assert.equal((await request(`/api/schools/2/${route}`,1)).status,403);});
    await t.test('cross-school student reads and writes hidden',async()=>{for(const [suffix,method] of [['current-location','GET'],['pass-history','GET'],['recall','POST'],['','PUT'],['','DELETE']])assert.equal((await request(`/api/students/2${suffix?'/'+suffix:''}`,1,method,method==='PUT'?{full_name:'Changed'}:undefined)).status,404);});
    await t.test('cross-school locations hidden',async()=>assert.equal((await request('/api/locations/2/occupants',1)).status,404));
    await t.test('cross-school scans denied',async()=>{for(const kind of ['qr','nfc'])assert.equal((await request(`/api/scan/${kind}`,1,'POST',{schoolId:2,qrValue:'qb',cardUid:'nb',locationCode:'B'})).status,403);});
    await t.test('cross-school create and query denied',async()=>{for(const path of ['students','locations']){assert.equal((await request(`/api/${path}?schoolId=2`,1)).status,403);assert.equal((await request(`/api/${path}`,1,'POST',{schoolId:2})).status,403);}});
    await t.test('same-school reads work',async()=>assert.equal((await request('/api/schools/1/roster',1)).status,200));
    await t.test('owner can provision supported school account',async()=>assert.equal((await request('/api/auth/register',3,'POST',{email:'teacher@example.invalid',password:'Synthetic-password',role:'TEACHER',schoolId:1})).status,200));
    await t.test('disabled account token and login rejected',async()=>{await run('UPDATE users SET is_active=0 WHERE id=1');assert.equal((await request('/api/students',1)).status,401);assert.equal((await request('/api/auth/login',null,'POST',{email:'u1@example.invalid',password:'Synthetic-password-123'})).status,401);});
    await t.test('no implicit bootstrap administrator',async()=>{const count=await new Promise((resolve,reject)=>db.get('SELECT COUNT(*) AS n FROM users',[],(err,row)=>err?reject(err):resolve(row.n)));assert.equal(count,4);assert.doesNotMatch(output,/Password:/);});
  } finally {
    if(proc && proc.exitCode===null){proc.kill();await once(proc,'exit');}
    await new Promise(resolve=>db.close(resolve)); await rm(dir,{recursive:true,force:true});
  }
});
