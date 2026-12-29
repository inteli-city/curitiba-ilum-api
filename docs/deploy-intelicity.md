# Publicar a API de pavimento dentro da Intelicity

Este guia publica a API (branch `main`) numa máquina da rede da Intelicity, em vez do Railway.

## Por que não o Railway

A atualização (`POST /v1/pavement/refresh` e o job de carga) lê a base de origem de Curitiba. Ela fica na rede
da Intelicity e só é alcançável pela VPN (`dev/compose.real.yml`). Um serviço no Railway roda fora dessa rede e
não tem rota até ela.

Formas de contornar no Railway, e por que não valem:

| Alternativa | Por que não |
| --- | --- |
| Abrir a base de origem para a internet | A base é de outro time e guarda o dado bruto. Abrir a porta do Postgres troca o controle de rede por senha. |
| Túnel ou VPN dentro do container do Railway | Cada serviço vira um cliente da VPN fora do controle da infra, com a credencial da VPN guardada num provedor externo. |
| Carga local e só as leituras no Railway | Funciona até a primeira atualização. Depois, o botão "Atualizar dados" do painel responde 503. |

A saída é a mesma do `obras-backend`, documentada em `obras-backend/docs/13-deploy.md`:
- uma máquina virtual (VM) por ambiente, dentro da rede;
- um runner self-hosted do GitHub Actions nela;
- o `.env` gerado a cada deploy a partir dos Environments do GitHub;
- um script versionado que constrói, migra e só libera depois do healthcheck.

## 1. Desenho

![Publicação dentro da Intelicity: fora da rede, a InteliLens chama a API por HTTPS com Basic e o runner busca o job no GitHub Actions; dentro da rede, a VM roda nginx, api, job e o runner; a api lê a base própria, o job grava nela, e só o job e o POST /refresh leem a base de origem, com SELECT](imagens/deploy-intelicity.svg)

**A API precisa de duas rotas de rede:**
- **de saída**, da VM até a base de origem e a base própria: a VPN resolve;
- **de entrada**, do servidor da InteliLens até a API: é a que costuma ficar esquecida.

A Lens chama a API pelo servidor dela. Por isso, onde a Lens roda decide como a API é exposta:

| A Lens roda | A API precisa |
| --- | --- |
| dentro da rede (VM ou cluster interno) | só de um nome interno com TLS |
| fora (Vercel ou outro provedor) | de uma entrada pública na borda da Intelicity (nginx ou balanceador com TLS), aberta para a internet ou só para os IPs de saída da Lens |

Essa escolha é da infra e precisa estar fechada antes do primeiro deploy.

A API aguenta exposição pública: todas as rotas `/v1` exigem Basic, há limite de requisições por IP, o `/docs` fecha
fora de `DEV` e a base de origem continua fechada. O que fica exposto é só a API, nunca o Postgres.

## 2. O que pedir à infra

| Item | Detalhe |
| --- | --- |
| **VM por ambiente** | Linux com Docker e Docker Compose v2, `rsync` e `git`. Cerca de 2 vCPU e 2 GB de RAM bastam para começar; meça depois da primeira carga real. |
| **Rota da VM até a base de origem** | Pela VPN, com o host e a porta do Postgres de Curitiba. Teste antes do deploy (seção 6). |
| **Usuário só com `SELECT` na origem** | Em `qualidade_pav.fato_rugosidade`, `public.segmentos_10m`, `public.dim_div_adm` e `public.dim_div_reg`. |
| **Base própria** | Um Postgres 17 para a API, com um usuário com escrita. Pode ser uma instância interna gerenciada ou o Postgres do compose na própria VM (seção 3). |
| **Runner self-hosted** | Registrado no repositório (ou na organização) com a label `back-<ambiente>`, com o usuário do runner no grupo `docker`. É o mesmo modelo dos runners `back-dev` e `back-homolog` do `obras-backend`. |
| **Pasta do deploy** | Por exemplo `/opt/homolog/curitiba-ilum-api`, com dono no usuário do runner. |
| **Nome e TLS** | Um nome, por exemplo `api-pavimento.<ambiente>.inteli.city`, com certificado no nginx da VM ou no balanceador da borda. |
| **Entrada para a Lens** | Conforme a tabela da seção 1. |

O repositório já está na organização: `github.com/inteli-city/curitiba-ilum-api`. Os runners e os Environments
se configuram nele, ou na organização.

## 3. Bancos

**Base de origem.** É de outro time e só recebe leitura. A URL vai em `SOURCE_DATABASE_URL` e precisa terminar com
`?options=-c%20default_transaction_read_only%3Don`; sem isso, a API recusa subir (ADR 0001). Mesmo com um
usuário só de `SELECT`, mantenha a opção: ela é a segunda trava.

**Base própria.** Guarda só o resumo mensal (`pavement_month`, `pavement_piece`, `pavement_division`) e as tabelas da
plataforma da factory. Todo o conteúdo dela pode ser refeito a partir da origem, com o job e a opção `--all`. Isso
define o quanto ela exige:

| Opção | Quando usar | Cuidados |
| --- | --- | --- |
| **Postgres interno gerenciado** | homolog e prod | backup do provedor; usuário com escrita só nesse banco |
| **Postgres do compose na VM** (`profile deps`) | dev, ou enquanto não há instância gerenciada | volume persistente; perder o volume custa só uma carga completa, sem perda de dado |

A URL dela vai em `DATABASE_URL`, **sem** a opção de somente leitura. Com a opção, a API recusa subir, porque
isso indica a origem no lugar errado.

## 4. Environments do GitHub

Crie os Environments `dev`, `homolog` e `prod` no repositório. Os nomes de secrets e variables são os mesmos nos
três, com valores diferentes. Use secret para o que é sigiloso: secret aparece mascarado no log.

Em `prod`, ligue *required reviewers* e restrinja *deployment branches* à branch de produção.

Cada secret e cada variable vira a variável de mesmo nome no `.env` da VM. Valor vazio não entra no `.env`.

**1. Obrigatórias pela API.** Vêm da backend-factory (autenticação Basic e Postgres). Sem qualquer uma, a API não
sobe.

| Nome | Tipo | Valor |
| --- | --- | --- |
| `BASIC_AUTH_USERNAME` | secret | usuário que a Lens guarda no conector |
| `BASIC_AUTH_PASSWORD` | secret | ≥ 32 caracteres, ex.: `openssl rand -base64 36`; o valor de exemplo é recusado fora de `DEV` |
| `DATABASE_URL` | secret | base própria, com escrita. A API recusa uma URL em modo somente leitura |

**2. Necessárias para o painel.** A API sobe sem elas, mas o painel não funciona em produção.

| Nome | Tipo | Valor | Sem ela |
| --- | --- | --- | --- |
| `SOURCE_DATABASE_URL` | secret | origem, com `?options=-c%20default_transaction_read_only%3Don` | o job não tem de onde ler e o `POST /refresh` responde 503 |
| `STAGE` | variable | `DEV`, `HOMOLOG` ou `PROD` | fica `DEV`: a senha de exemplo é aceita e o `/docs` fica aberto |
| `OPENAPI_SERVER_URL` | variable | URL pública **base** da API, sem caminho, ex.: `https://api-pavimento.homolog.inteli.city`. Não é a URL do spec: ele fica em `<base>/docs/json`, atrás do login do `/docs` fora de `DEV` | o OpenAPI sai sem `servers`, e a URL base do conector da Lens tem de ser preenchida à mão |

**3. Recomendadas.** Opcionais, mas mudam o comportamento atrás do nginx.

| Nome | Tipo | Valor | Sem ela |
| --- | --- | --- | --- |
| `TRUST_PROXY` | variable | rede do bridge do Docker, por onde o nginx do host chega: `172.16.0.0/12` | todos os clientes dividem o mesmo limite de requisições, o do IP do nginx |
| `DOCS_USER` | variable | usuário do `/docs` | o `/docs` responde 403 fora de `DEV` |
| `DOCS_PASSWORD_SHA256` | secret | SHA-256 em hex da senha do `/docs` (`printf %s 'senha' \| sha256sum`) | idem. `DOCS_USER` e esta vão juntas: só uma das duas impede a API de subir |

**4. Com padrão.** Só defina para mudar o padrão.

| Nome | Tipo | Padrão |
| --- | --- | --- |
| `PAVEMENT_IBGE_CODE` | variable | `4106902` (Curitiba) |
| `LOG_LEVEL` | variable | `info` |
| `RATE_LIMIT_MAX` | variable | `100` por IP, por minuto. A Lens chama a API sempre do mesmo IP: aumente se o painel tiver muitos usuários |
| `DATABASE_POOL_MAX` | variable | `10` |

As demais variáveis da API também têm padrão. A lista completa está em `.env.example` e em
`src/infrastructure/config/environment.ts`.

**Só do workflow.** `DEPLOY_PATH` (variable) é a pasta do deploy na VM, ex.: `/opt/homolog/curitiba-ilum-api`. A API
não a lê.

## 5. Arquivos a acrescentar ao repositório

Três arquivos, no modelo do `obras-backend`. Eles não mudam a aplicação.

### 5.1 `.github/workflows/deploy-intelicity.yml`

Disparo manual, com a escolha do ambiente. Antes de transportar qualquer coisa para a VM, roda o mesmo
`pnpm quality` do CI.

```yaml
name: deploy-intelicity

on:
  workflow_dispatch:
    inputs:
      environment:
        description: Ambiente alvo
        type: choice
        options: [dev, homolog, prod]
        default: dev

concurrency:
  group: deploy-${{ inputs.environment }}
  cancel-in-progress: false

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
        with:
          run_install: false
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm quality

  deploy:
    needs: verify
    runs-on: [self-hosted, "back-${{ inputs.environment }}"]
    environment: ${{ inputs.environment }}
    timeout-minutes: 30
    env:
      DEPLOY_PATH: ${{ vars.DEPLOY_PATH }}
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false

      - name: Sincroniza o código na pasta do deploy
        run: |
          : "${DEPLOY_PATH:?defina a variable DEPLOY_PATH no Environment}"
          mkdir -p "$DEPLOY_PATH"
          # Proteção do obras-backend: o --delete apagaria uma pasta que não é deste deploy.
          if [ -n "$(ls -A "$DEPLOY_PATH")" ] && [ ! -f "$DEPLOY_PATH/.curitiba-ilum-api-deploy" ]; then
            echo "::error::$DEPLOY_PATH tem conteúdo de outro deploy. Use uma pasta dedicada."
            exit 1
          fi
          touch "$DEPLOY_PATH/.curitiba-ilum-api-deploy"
          rsync -a --delete \
            --exclude '.git' --exclude 'node_modules' --exclude 'dist' \
            --exclude '.env' --exclude '.curitiba-ilum-api-deploy' \
            ./ "$DEPLOY_PATH/"

      - name: Gera o .env a partir do Environment
        # Os valores entram por env, e não interpolados no script. Só as variáveis com valor são gravadas:
        # uma linha vazia como `DOCS_USER=` impede a API de subir.
        env:
          V_STAGE: ${{ vars.STAGE }}
          V_SERVICE_VERSION: ${{ github.ref_name }}
          V_COMMIT_SHA: ${{ github.sha }}
          V_LOG_LEVEL: ${{ vars.LOG_LEVEL || 'info' }}
          V_TRUST_PROXY: ${{ vars.TRUST_PROXY }}
          V_RATE_LIMIT_MAX: ${{ vars.RATE_LIMIT_MAX || '100' }}
          V_OPENAPI_SERVER_URL: ${{ vars.OPENAPI_SERVER_URL }}
          V_DOCS_USER: ${{ vars.DOCS_USER }}
          V_DOCS_PASSWORD_SHA256: ${{ secrets.DOCS_PASSWORD_SHA256 }}
          V_BASIC_AUTH_USERNAME: ${{ secrets.BASIC_AUTH_USERNAME }}
          V_BASIC_AUTH_PASSWORD: ${{ secrets.BASIC_AUTH_PASSWORD }}
          V_DATABASE_URL: ${{ secrets.DATABASE_URL }}
          V_SOURCE_DATABASE_URL: ${{ secrets.SOURCE_DATABASE_URL }}
          V_DATABASE_POOL_MAX: ${{ vars.DATABASE_POOL_MAX || '10' }}
          V_PAVEMENT_IBGE_CODE: ${{ vars.PAVEMENT_IBGE_CODE || '4106902' }}
        run: |
          umask 077
          out="$DEPLOY_PATH/.env"
          : > "$out"
          # Entre aspas simples: o Compose interpola `$` nos valores do .env, e uma senha com `$` chegaria
          # cortada. Aspas simples não têm escape, então um valor com `'` é recusado.
          put() {
            [ -n "$2" ] || return 0
            case "$2" in *"'"*) echo "::error::$1 não pode conter aspas simples"; exit 1 ;; esac
            printf "%s='%s'\n" "$1" "$2" >> "$out"
          }
          put STAGE "$V_STAGE"
          put SERVICE_NAME curitiba-ilum-api
          put SERVICE_VERSION "$V_SERVICE_VERSION"
          put COMMIT_SHA "$V_COMMIT_SHA"
          put LOG_LEVEL "$V_LOG_LEVEL"
          put HOST 0.0.0.0
          put PORT 3000
          put TRUST_PROXY "$V_TRUST_PROXY"
          put RATE_LIMIT_MAX "$V_RATE_LIMIT_MAX"
          put OPENAPI_SERVER_URL "$V_OPENAPI_SERVER_URL"
          put DOCS_USER "$V_DOCS_USER"
          put DOCS_PASSWORD_SHA256 "$V_DOCS_PASSWORD_SHA256"
          put BASIC_AUTH_USERNAME "$V_BASIC_AUTH_USERNAME"
          put BASIC_AUTH_PASSWORD "$V_BASIC_AUTH_PASSWORD"
          put DATABASE_URL "$V_DATABASE_URL"
          put SOURCE_DATABASE_URL "$V_SOURCE_DATABASE_URL"
          put DATABASE_POOL_MAX "$V_DATABASE_POOL_MAX"
          put PAVEMENT_IBGE_CODE "$V_PAVEMENT_IBGE_CODE"
          put OUTBOX_ENABLED false
          for required in STAGE BASIC_AUTH_USERNAME BASIC_AUTH_PASSWORD DATABASE_URL SOURCE_DATABASE_URL; do
            grep -q "^$required=" "$out" || { echo "::error::falta $required no Environment"; exit 1; }
          done

      - name: Constrói, migra e sobe
        run: bash "$DEPLOY_PATH/scripts/deploy-intelicity.sh"

      - name: Libera espaço das imagens antigas deste projeto
        if: always()
        run: docker image prune -f --filter 'label=com.docker.compose.project=curitiba-ilum-api'

      - name: Resumo
        run: |
          {
            echo "### Deploy \`${{ inputs.environment }}\`"
            echo "- commit: \`${{ github.sha }}\`"
            echo "- caminho: \`$DEPLOY_PATH\`"
          } >> "$GITHUB_STEP_SUMMARY"
```

Duas armadilhas do `.env` que o passo evita:
- **Variável vazia.** Uma linha vazia não vale como ausente: `DOCS_USER=`, `DOCS_PASSWORD_SHA256=`,
  `OPENAPI_SERVER_URL=` ou `SOURCE_DATABASE_URL=` impedem a API de subir. O passo só grava as variáveis com valor e
  para logo se faltar uma obrigatória.
- **`$` nos valores.** O Compose interpreta `$` no `.env`: `senha$abc` chega à API como `senha`. O passo grava cada
  valor entre aspas simples, que o Compose lê como texto literal. A única restrição é não usar aspas simples num
  segredo.

### 5.2 `scripts/deploy-intelicity.sh`

Roda na VM, a partir da pasta do deploy. A migration roda **antes** de a API atender e usa a própria imagem: os
arquivos de `migrations/` e `tools/` entram como volume, porque a imagem não os leva.

```bash
#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

compose() {
  docker compose -p curitiba-ilum-api -f docker-compose.yml -f deploy/compose.intelicity.yml "$@"
}

echo '==> construindo a imagem'
compose build api

echo '==> migrando a base própria'
compose run --rm --no-deps \
  -v "$PWD/migrations:/app/migrations:ro" \
  -v "$PWD/tools:/app/tools:ro" \
  --entrypoint node api tools/migrate.mjs

echo '==> subindo a API'
if ! compose up -d --wait --remove-orphans api; then
  echo 'a API não ficou saudável' >&2
  compose ps >&2
  compose logs --tail 80 api >&2
  exit 1
fi

compose ps
```

O portão é o `--wait`: ele só devolve o controle quando o healthcheck do `Dockerfile` (`/health/live`) passa. O
`/health/ready`, que testa a base própria, fica para a conferência da seção 7.

### 5.3 `deploy/compose.intelicity.yml`

Soma-se ao `docker-compose.yml` sem mudá-lo.
- A API escuta só no loopback, e quem a expõe é o nginx.
- O job usa a mesma imagem.
- O Postgres do compose não sobe por padrão: a base própria é externa. Para usar o do compose, veja a seção 3.

```yaml
services:
  api:
    ports: !override
      - '127.0.0.1:3000:3000'
    restart: unless-stopped
  job:
    restart: 'no'
```

## 6. Primeiro deploy

Siga na ordem; cada passo depende do anterior.

1. **Teste a rede, na VM, antes de tudo.** Os dois comandos devem responder `1`:

   ```bash
   docker run --rm postgres:17-alpine psql "$SOURCE_DATABASE_URL" -Atc 'select 1'
   ```

   ```bash
   docker run --rm postgres:17-alpine psql "$DATABASE_URL" -Atc 'select 1'
   ```

   Se a origem não responder, os containers não estão enxergando a rota da VPN. Isso costuma ser DNS: use o IP no
   host da URL, ou configure `dns:` no compose.
2. **Confira a permissão na origem.** Com a URL de `SOURCE_DATABASE_URL`, `select count(*) from
   qualidade_pav.fato_rugosidade where ibge_code = '4106902'` deve funcionar, e um `create table` deve falhar.
3. **Acrescente os três arquivos da seção 5** ao repositório, numa branch, e integre.
4. **Rode o workflow** em *Actions › deploy-intelicity › Run workflow*, com o ambiente `dev`.
5. **Faça a primeira carga**, que traz todo o histórico. Use o job, e não o `POST /refresh`, porque o job não
   depende do prazo do proxy:

   ```bash
   cd /opt/<ambiente>/curitiba-ilum-api
   ```

   ```bash
   docker compose -p curitiba-ilum-api -f docker-compose.yml -f deploy/compose.intelicity.yml --profile jobs run --rm job dist/composition/run-job.js pavement.refresh-summary
   ```

   O log `pavement.summary_refreshed` lista os meses carregados. Anote quanto tempo levou: é a referência para o
   prazo do nginx.
6. **Configure o nginx** (seção 8) e confira pela URL pública (seção 7).
7. **Repita para `homolog`** e, depois da conferência dos dados, para `prod`.

## 7. Conferência

| O quê | Como | Esperado |
| --- | --- | --- |
| A API está viva | `curl -s https://<api>/health/ready` | `"status":"ready"`, com `postgres: up` |
| A Basic funciona | `curl -s -u "$USER:$SENHA" https://<api>/v1/pavement/months` | 23 meses ou mais, com `default_month` |
| Sem credencial é recusado | `curl -s -o /dev/null -w '%{http_code}' https://<api>/v1/pavement/months` | `401` |
| O `/docs` está fechado | abrir `https://<api>/docs` | pede o login do `DOCS_USER` |
| A atualização alcança a origem | `curl -s -X POST -u "$USER:$SENHA" https://<api>/v1/pavement/refresh` | `200` com `unchanged_months`; um `503` indica que a VM não alcança a origem |

Na base real, confira também os dois pontos que a base sintética não prova:
- **`data_filtro` sempre no dia 1º.** Linhas com outra data não entram; o log avisa com `pavement.source_month_empty`.
- **Escala de `cor`.** Agora segue o dicionário (1 = Péssimo, 5 = Ótimo): compare com o `cor_texto`.

## 8. nginx da VM

```nginx
server {
    listen 443 ssl;
    server_name api-pavimento.homolog.inteli.city;

    ssl_certificate     /etc/ssl/certs/api-pavimento.crt;
    ssl_certificate_key /etc/ssl/private/api-pavimento.key;

    client_max_body_size 1m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Request-Id $request_id;
        # O POST /refresh responde ao terminar a carga dos meses novos. A Lens espera até 180 s.
        proxy_read_timeout 300s;
    }
}
```

- **`TRUST_PROXY`.** O nginx chega à API pelo bridge do Docker. Com `TRUST_PROXY=172.16.0.0/12`, o IP real do
  cliente vale para o limite de requisições; sem isso, todos dividem o mesmo limite.
- **Balanceador na frente.** Se houver um balanceador da Intelicity antes do nginx, acrescente a rede dele no
  `TRUST_PROXY` e repita o `proxy_read_timeout` nele.

## 9. Ligar a InteliLens

1. **Conector.** No projeto da Lens, cadastre a API.
   - Fora de `DEV` o `/docs` exige login, e a Lens importa o OpenAPI sem credencial. Por isso, envie o arquivo
     `docs/openapi.json` do repositório no lugar da URL.
   - A URL base vem do `servers` do arquivo; confira se é a de `OPENAPI_SERVER_URL`.
   - Autenticação: Basic, com `BASIC_AUTH_USERNAME` e `BASIC_AUTH_PASSWORD` do Environment.
2. **Ações do painel.** Em *Configurações › API › Ações do painel*, marque `POST /v1/pavement/refresh`. Ele vira o botão
   "Atualizar dados" na barra do painel.
3. **Lens fora da rede.** A Lens só aceita conector em `https` público, sem `localhost`. Se ela não alcançar a URL,
   o problema é a entrada da seção 1.

## 10. Operação

| Situação | O que fazer |
| --- | --- |
| Publicar uma versão nova | Rodar o workflow de novo no ambiente. Ele reconstrói a imagem, aplica as migrations que faltam e sobe. |
| Voltar uma versão | Rodar o workflow a partir do commit anterior: em *Run workflow*, escolha a branch ou a tag. Uma migration já aplicada não é desfeita; a correção de banco é sempre uma migration nova. |
| Mês novo na origem | O usuário usa "Atualizar dados" no painel. Nada se atualiza sozinho (ADR 0006). |
| Recarregar um mês corrigido | O job com `--month=AAAA-MM`. |
| Refazer tudo (mudou a tradução de `cor` no código, ou a base própria se perdeu) | O job com `--all`. |
| Ver os logs | `docker compose -p curitiba-ilum-api logs -f api`, na pasta do deploy. Os logs são JSON, um por linha. |
| Diagnóstico | A tabela "Resumo mensal do pavimento" em `docs/runbook.md`. |

## 11. O que este guia não cobre

- **Imagem promovida entre ambientes.** Aqui cada VM constrói a sua imagem a partir do mesmo commit, como no
  `obras-backend`.
  - O `deploy-container.yml` do repositório publica uma imagem no ECR, para promover a mesma digest de homologação
    para produção.
  - Os dois caminhos convivem. Para usar o ECR, troque o `compose build` do script por um `docker pull` da digest,
    com a VM autorizada no ECR.
- **Observabilidade.** A telemetria fica desligada até haver coletor: preencha `OTEL_EXPORTER_OTLP_ENDPOINT` e
  republique.
- **Backup da base própria.** Ela pode ser refeita a partir da origem, então o backup só serve para não repetir a
  carga completa.

## 12. O que foi testado

Em 29/12/2026, numa máquina com Docker, com o código desta branch e um Postgres descartável no lugar das duas bases.

**Funcionou:**
- **`.env`:** o passo de geração do workflow, extraído deste guia, gravou só as variáveis com valor, entre aspas
  simples. Ele parou com erro quando faltou uma obrigatória ou quando um valor tinha aspas simples.
- **Script:** `scripts/deploy-intelicity.sh` construiu a imagem, aplicou as duas migrations e subiu a API saudável
  em `STAGE=HOMOLOG`. Rodado de novo, passou sem migration pendente.
- **Primeira carga:** pelo job, com o log `pavement.summary_refreshed`.
- **Conferências da seção 7:**
  - `ready`, 23 meses, 401 sem credencial;
  - `/docs` em 403 sem `DOCS_USER` e aberto com ele;
  - `servers` com a URL pública;
  - `refresh` com 200, e 400 com `content-type` JSON sem corpo.
- **Senhas:** uma senha com `$` e espaço autenticou.
- **Somente leitura:** a URL com a opção bloqueou `create table` até para o superusuário.

**Não testado daqui:** o runner self-hosted, a rota da VPN até a base real, o nginx e o certificado, e o tempo da
carga na base real.
