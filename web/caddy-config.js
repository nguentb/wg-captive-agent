"use strict";
const fs = require("node:fs"), path = require("node:path");
function parse(text) {
  const out={};
  for(const line of text.split(/\r?\n/)) {
    const m=line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);if(!m)continue;
    let value=m[2].trim();if((value.startsWith("'")&&value.endsWith("'"))||(value.startsWith('"')&&value.endsWith('"')))value=value.slice(1,-1);
    out[m[1]]=value;
  }return out;
}
function validate(domain,email,publicPort,upstreamPort) {
  if(!/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(domain))throw Error("Invalid SSL domain");
  if(!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email))throw Error("Invalid SSL email");
  for(const port of [publicPort,upstreamPort])if(!/^[1-9][0-9]{0,4}$/.test(String(port))||Number(port)>65535)throw Error("Invalid SSL port");
  if(Number(publicPort)===Number(upstreamPort)||[80,443].includes(Number(upstreamPort)))throw Error("Public and private ports must differ; private port cannot be 80/443");
}
function site(domain,email,publicPort,upstreamPort) {
  validate(domain,email,publicPort,upstreamPort);
  return `# Managed wg-captive admin proxy. Website/WireGuard routes are separate.\nhttps://${domain}:${publicPort} {\n reverse_proxy 127.0.0.1:${upstreamPort}\n header X-Content-Type-Options nosniff\n header Referrer-Policy no-referrer\n}\n`;
}
function write(file,text) {
  const tmp=`${file}.${process.pid}.tmp`;
  try{fs.writeFileSync(tmp,text,{mode:0o600,flag:"wx"});fs.renameSync(tmp,file);}finally{fs.rmSync(tmp,{force:true});}
}
function patchEnv(file,patch) {
  const text=fs.readFileSync(file,"utf8");
  const lines=text.split(/\r?\n/).filter(line=>{const m=line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=/);return !m||!(m[1] in patch);});
  for(const [key,value]of Object.entries(patch))lines.push(`${key}='${String(value).replace(/'/g,"'\\''")}'`);
  write(file,lines.join("\n").replace(/\n*$/,"\n"));
}
function apply(envFile,stateFile,stack,domain,email,publicPort,upstreamPort) {
  validate(domain,email,publicPort,upstreamPort);
  if(!path.isAbsolute(stack)||path.resolve(stack)==="/")throw Error("Invalid Caddy stack directory");
  const before=parse(fs.readFileSync(envFile,"utf8"));
  const prior=fs.existsSync(stateFile)?JSON.parse(fs.readFileSync(stateFile,"utf8")):null;
  if(prior&&prior.stack!==stack)throw Error("Caddy already managed in a different directory");
  const state={stack,domain,email,publicPort:String(publicPort),upstreamPort:String(upstreamPort),originalHost:prior?.originalHost??before.ADMIN_HOST??"0.0.0.0",originalPort:prior?.originalPort??before.ADMIN_PORT??"51822"};
  write(stateFile,JSON.stringify(state)+"\n");
  patchEnv(envFile,{ADMIN_HOST:"127.0.0.1",ADMIN_PORT:String(upstreamPort)});
  return state;
}
function restore(envFile,stateFile) {
  const state=JSON.parse(fs.readFileSync(stateFile,"utf8"));
  patchEnv(envFile,{ADMIN_HOST:state.originalHost,ADMIN_PORT:state.originalPort});
  fs.rmSync(stateFile);return state;
}
if(require.main===module){
  try{
    const env=process.env.AGENT_ENV_FILE||"/etc/wg-captive-agent.env",state=process.env.CADDY_STATE_FILE||"/etc/wg-captive-caddy.json";
    const [action,...args]=process.argv.slice(2);
    if(action==="site")process.stdout.write(site(...args));
    else if(action==="apply")apply(env,state,...args);
    else if(action==="restore")restore(env,state);
    else if(action==="env")process.stdout.write(parse(fs.readFileSync(env,"utf8"))[args[0]]||"");
    else if(action==="state")process.stdout.write(fs.existsSync(state)?String(JSON.parse(fs.readFileSync(state,"utf8"))[args[0]]||""):"");
    else throw Error("Usage: caddy-config.js site|apply|restore|env|state");
  }catch(error){console.error(error.message);process.exitCode=1;}
}
module.exports={parse,validate,site,patchEnv,apply,restore};
