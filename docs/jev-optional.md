# Jev opcional no FXMIND

O FXMIND funciona 100% sem Jev. As decisões locais permanecem a fonte padrão.
Jev é uma segunda camada *opt-in*, apenas para desempate semântico; não executa
alterações nem substitui as evidências exigidas pelos gates do FXMIND.

## Configuração

Execute `fxmind jev` em um terminal interativo (ou aceite a configuração da Jev durante `fxmind init`). A chave é pedida com entrada oculta, nunca por argumento ou pelo chat, e fica em `~/.fxmind/jev.env`. Isso configura a integração; não baixa um modelo e não testa a autenticação na API. Reinicie o agente/MCP ao terminar.

Para ajustar manualmente o arquivo **local** `~/.fxmind/jev.env` (ignorado pelo Git):

```dotenv
FXMIND_JEV_ENABLED=true
FXMIND_JEV_API_KEY=
FXMIND_JEV_MIN_CONFIDENCE=0.75
FXMIND_JEV_TIMEOUT_MS=2500
FXMIND_JEV_TOOL_ROUTING_ENABLED=false
```

1. Cole a chave no `FXMIND_JEV_API_KEY=` no arquivo local, sem compartilhá-la no chat ou Git.
2. A chave nesse arquivo já liga a classificação híbrida. `FXMIND_JEV_ENABLED=false` desliga; com a chave só no ambiente ou no `.env` do projeto, é preciso `FXMIND_JEV_ENABLED=true`.
3. Opcionalmente mude `FXMIND_JEV_TOOL_ROUTING_ENABLED=true` para ativar desempate de ferramentas MCP somente quando as regras locais forem ambíguas.
4. Reinicie o processo do painel/MCP/CLI para garantir o uso dos valores atuais.

A prioridade é: ambiente do processo > `.env` do projeto (ou do pacote em chamadas legadas) > `~/.fxmind/jev.env`. Também é aceito
`TYPESAFE_API_KEY` como alternativa à chave `FXMIND_JEV_API_KEY`.
O arquivo de configuração fica no diretório do pacote FXMIND, não no frontend
nem em cada repositório consumidor.

## Comportamento

- **Desligado ou sem chave:** zero chamadas externas; comportamento local original.
- **Classificação:** apenas solicitações com heurística incerta e sem playbook válido são consultadas em `jev-latest`. Playbook validado e classificação local de alta confiança não geram chamadas.
- **Memória:** a busca é toda local. A ordenação pelo Jev saiu na 1.3.0: em 57 perguntas reais ela mudou 1 resultado.
- **Barra de esforço:** em `auto`, o Jev responde primeiro (com chave) e o Haiku decide quando ele está em dúvida, lento ou fora do ar. Sem chave, o Haiku decide.
- **Ferramentas:** `fxmind_route_tool` sugere a próxima ferramenta de descoberta em modo somente leitura, sem executá-la. O painel e o hook Claude recebem a sugestão automaticamente quando adequado. O Jev só desempata candidatos locais; recebe apenas sinais genéricos de intenção e identificadores/descrições fixas de ferramentas, nunca solicitações completas, caminhos, código ou segredos. Um playbook verificado prevalece. Gates e permissões existentes continuam obrigatórios.
- **Baixa confiança, timeout, HTTP 4xx/5xx, conexão indisponível ou resposta inesperada:** devolve a decisão local, sem travar o agente.
- **Gate V/C:** permanecem com verificação real, resultados observados e revisão independente, sem delegação de aprovação ao Jev.

A requisição é feita **somente pelo backend Node**, via HTTPS para
`https://api.typesafe.ai/v1/systemone`. O frontend não recebe a chave.
O formato da API usa `model`, `state` e `questions` do tipo `choice`.
Veja: https://github.com/typesafe-ai/typesafe-sdk-js

## Medição (26/12/2026)

| Uso | Sem Jev | Com Jev | Padrão |
|---|---|---|---|
| Barra de esforço, 75 casos, 2 rodadas | Haiku: 67 a 72, ~650 ms | Jev: 70 e 69, ~200 ms; `auto`: 71 e 71 (calculado) | `auto` |
| Tipo de tarefa, 46 frases | 16 | 43, ~190 ms | ligado com a chave em `jev.env` |
| Ferramenta, 28 frases | 14; 21 com as regras locais novas | 17, com as regras antigas | desligado |

## Testar

```powershell
cd F:\FXMIND\fxmind
npm test
node -e "console.log(require('./scripts/lib/jev').jevStatus())"
```

O comando de status indica apenas se a integração está configurada/ativa;
nunca imprime a chave. Testes usam respostas simuladas e não consomem API.
Sem uma chave preenchida, o teste de conexão real fica pendente.

Para desligar instantaneamente: `FXMIND_JEV_ENABLED=false`, sem editar código.
