// Addons: optional parts of fxmind. Each switch acts at once; adding one shows first what it brings and runs.
export const addonState = () => ({ list: null, ready: true, error: '', panel: '', source: '', from: null, preview: null, open: '', busy: '', env: {}, tests: {}, make: { name: '', goal: '', mcp: false }, prompt: '' });

const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
const missingEnv = a => a.env.filter(e => !e.set && !e.optional);

export function addonsPage(s, ui) {
  const { esc, textField, switchField, stateMessage } = ui;
  const button = (action, label, o={}) => '<button class="btn'+(o.primary?' primary':'')+'" type="button" data-action="'+action+'"'+(o.id?' data-id="'+esc(o.id)+'"':'')
    +(o.expanded!==undefined?' aria-expanded="'+o.expanded+'"':'')+(s.busy?' disabled':'')+'>'+esc(s.busy===action+(o.id||'')?o.busy||label:label)+'</button>';
  const servers = list => list.map(x => '<li><span>MCP</span><code>'+esc(x.runs)+'</code>'+(x.tools?'<small>'+plural(x.tools.length,'ferramenta','ferramentas')+'</small>':'')+'</li>').join('');
  const skills = list => list.map(x => '<li><span>Skill</span><code>'+esc(x)+'</code></li>').join('');

  function preview(p) {
    return '<div class="addon-preview"><h2>'+esc(p.label)+'</h2><p>'+esc(p.description)+'</p>'
      +'<ul class="addon-parts">'+skills(p.skills)+servers(p.servers)+'</ul>'
      +(p.servers.length?'<p class="addon-note">Os itens MCP acima são programas ou serviços que vão rodar com o seu acesso. Instale só se confia na origem.</p>':'')
      +'<div class="addon-actions">'+button('addon-install',p.installed?'Atualizar e usar aqui':'Instalar e usar aqui',{primary:true,busy:'Instalando…'})+button('addon-cancel','Cancelar')+'</div></div>';
  }
  const add = '<section class="addon-panel"><form class="addon-source" data-submit="addon-preview">'
    +textField('Repositório ou pasta',s.source,'addon.source',{placeholder:'dono/repositorio, endereço git ou pasta'})
    +button('addon-preview','Ver o que ele traz',{primary:!s.preview,busy:'Buscando…'})+'</form>'+(s.preview?preview(s.preview):'')+'</section>';
  const make = '<section class="addon-panel"><p>Descreva o addon e cole o prompt no seu agente. Ele escreve, confere e instala.</p>'
    +'<div class="fields">'+textField('Nome (opcional)',s.make.name,'addon.make.name',{placeholder:'pacotevm'})+'</div>'
    +'<label class="field"><span>O que ele deve fazer</span><textarea data-field="addon.make.goal" rows="4" placeholder="Ex.: gerenciar minhas VMs da PacketVM: listar, reiniciar e ver consumo">'+esc(s.make.goal)+'</textarea></label>'
    +switchField('Precisa agir em um sistema (servidor MCP)',s.make.mcp,'addon.make.mcp')
    +'<div class="addon-actions">'+button('addon-prompt','Copiar prompt',{primary:true,busy:'Copiando…'})+'</div>'
    +(s.prompt?'<label class="field"><span>Prompt</span><textarea readonly rows="8" id="addon-prompt-text">'+esc(s.prompt)+'</textarea></label>':'')+'</section>';

  function row(a) {
    const open = s.open === a.id, need = missingEnv(a), draft = s.env[a.id] || {}, tests = s.tests[a.id];
    const brings = [a.skills.length && plural(a.skills.length,'skill','skills'), a.servers.length && plural(a.servers.length,'servidor MCP','servidores MCP')].filter(Boolean).join(' · ');
    if (!a.installed) return '<li class="addon"><div class="addon-head"><div class="addon-name"><strong>'+esc(a.id)+'</strong><small>O projeto usa este addon, mas ele não está neste computador.'+(a.from?' Origem: '+esc(a.from):'')+'</small></div>'
      +(a.from?button('addon-fetch','Ver e instalar',{id:a.id,primary:true}):'')+button('addon-off','Parar de usar',{id:a.id})+'</div></li>';
    const details = !open ? '' : '<div class="addon-body">'
      +(a.skills.length||a.servers.length?'<ul class="addon-parts">'+skills(a.skills)+servers(a.servers)+'</ul>':'')
      +(a.env.length?'<div class="fields">'+a.env.map(e => textField(e.name+(e.optional?' (opcional)':''), draft[e.name]||'', 'addon.env.'+a.id+'.'+e.name,
          {type:e.secret?'password':'text', placeholder:e.set?'Salvo. Digite para trocar':e.description})).join('')+'</div>':'')
      +(tests?'<ul class="addon-tests">'+tests.map(t => '<li><span class="tag '+(t.ok?'good':'bad')+'">'+(t.ok?'Funciona':'Falhou')+'</span><span>'+esc(t.name+': '+(t.ok?t.tools.join(', ')||'sem ferramentas':t.error))+'</span></li>').join('')+'</ul>':'')
      +'<div class="addon-actions">'+(a.env.length?button('addon-env','Salvar valores',{id:a.id,primary:true,busy:'Salvando…'}):'')+(a.servers.length?button('addon-test','Testar',{id:a.id,busy:'Testando…'}):'')
      +(a.page?'<button class="btn" type="button" data-page="'+esc(a.page)+'"'+(a.active?'':' disabled')+'>Configurar</button>':'')
      +(a.source==='external'?button('addon-remove','Remover deste computador',{id:a.id}):'')+'</div></div>';
    return '<li class="addon"><div class="addon-head"><div class="addon-name"><strong>'+esc(a.label)+'</strong><small>'+esc(a.description)+'</small>'
      +'<small class="addon-meta">'+esc([brings,'de '+a.from].filter(Boolean).join(' · '))+'</small></div>'
      +(a.active&&need.length?'<span class="tag bad">Falta '+esc(need.map(e=>e.name).join(', '))+'</span>':'')
      +button('addon-open',open?'Fechar':'Detalhes',{id:a.id,expanded:open})
      +'<label class="switch"><input type="checkbox" data-field="addon.active.'+esc(a.id)+'" aria-label="Usar '+esc(a.label)+' neste projeto" '+(a.active?'checked ':'')+(s.busy||!s.ready?'disabled':'')+'/><i aria-hidden="true"></i></label></div>'+details+'</li>';
  }
  const body = s.error ? stateMessage('Não foi possível ler os addons', s.error)
    : !s.list ? stateMessage('Carregando addons…')
    : (s.ready?'':'<p class="addon-note">Este projeto ainda não tem o fxmind. Instale-o para usar addons aqui.</p>')+'<ul class="addons">'+s.list.map(row).join('')+'</ul>';
  return '<div class="page"><header class="page-head"><h1>Addons</h1>'
    +button('addon-panel','Criar com prompt',{id:'make',expanded:s.panel==='make'})+button('addon-panel','Adicionar',{id:'add',expanded:s.panel==='add',primary:true})+'</header>'
    +'<p class="page-lead">Partes opcionais do fxmind, por projeto. Mudanças valem na próxima sessão do agente.</p>'
    +(s.panel==='add'?add:s.panel==='make'?make:'')+body+'</div>';
}

export function addonField(s, parts, value) {
  if (parts[1] === 'source') { s.source = value; s.from = null; }
  else if (parts[1] === 'make') s.make[parts[2]] = value;
  else if (parts[1] === 'env') (s.env[parts[2]] ||= {})[parts[3]] = value;
}

/** Runs an action. `base` is the project's addons endpoint. Returns whether what agents or pages see may have changed. */
export async function addonAct(s, action, id, { api, base, render, notify }) {
  const url = id ? base+'/'+encodeURIComponent(id) : base;
  const take = data => { if (data.addons) { s.list = data.addons; s.ready = data.ready; } };
  const find = () => s.list.find(a => a.id === id);
  if (action === 'addon-panel') { s.panel = s.panel === id ? '' : id; s.preview = null; render(); return false; }
  if (action === 'addon-cancel') { s.preview = null; s.panel = ''; s.source = ''; s.from = null; render(); return false; }
  if (action === 'addon-open') { s.open = s.open === id ? '' : id; render(); return false; }
  if (action === 'addon-remove' && !confirm('Remover '+find().label+' deste computador? As chaves salvas para ele também serão apagadas.')) return false;
  if (s.busy) return false;
  s.busy = action+(id||''); render();
  let changed = false;
  try {
    if (action === 'addon-load') { take(await api(base)); s.error = ''; }
    else if (action === 'addon-on' || action === 'addon-off') { take(await api(url,'PUT',{active:action==='addon-on'})); changed = true; }
    else if (action === 'addon-fetch') { const a = find(); s.panel = 'add'; s.source = a.from; s.from = {ref:a.ref, path:a.path}; s.preview = null; s.preview = (await api(base,'POST',{source:s.source,...s.from,preview:true})).preview; }
    else if (action === 'addon-preview') { s.preview = null; s.preview = (await api(base,'POST',{source:s.source,...s.from,preview:true})).preview; }
    else if (action === 'addon-install') {
      const data = await api(base,'POST',{source:s.source,...s.from,force:s.preview.installed});
      take(data); s.open = data.id; s.panel = ''; s.preview = null; s.source = ''; s.from = null; changed = true;
      const need = missingEnv(s.list.find(a => a.id === data.id));
      notify(need.length ? 'Instalado. Preencha '+need.map(e => e.name).join(', ') : 'Instalado e em uso neste projeto');
    }
    else if (action === 'addon-env') { take(await api(url,'PUT',{env:s.env[id]||{}})); delete s.env[id]; notify('Valores salvos neste computador'); }
    else if (action === 'addon-test') { s.tests[id] = (await api(url+'/test','POST',{})).results; take(await api(base)); }
    else if (action === 'addon-remove') { take(await api(url,'DELETE')); s.open = ''; delete s.env[id]; delete s.tests[id]; changed = true; notify('Addon removido'); }
    else if (action === 'addon-prompt') {
      s.prompt = (await api('/addons/prompt','POST',s.make)).prompt;
      // The clipboard can be refused; the text is on the page either way.
      try { await navigator.clipboard.writeText(s.prompt); notify('Prompt copiado. Cole no seu agente'); } catch { notify('Copie o prompt abaixo'); }
    }
  } catch (e) {
    if (action === 'addon-load') s.error = e.message; else notify(e.message, true);
  } finally { s.busy = ''; render(); }
  return changed;
}
