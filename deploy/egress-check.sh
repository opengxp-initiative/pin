#!/bin/sh
# FR-37 negative network test. Exit 0 only if every check holds:
# - the app's networks are all internal and in gateway mode `isolated` (Docker Engine 28+), the app has no published
#   port, no extra host entry and no provider secret;
# - from the app's networks there is no default route, no route to the Docker host's bridge address (docker0) or to
#   the DGX relay address, and no TCP connection to the model hosts, the relay port or the bridge address;
# - from the gateway's networks the model hosts are reachable and the relay address is on-link (controls that prove
#   the probes work);
# - on a running deployment, the same from inside the real app container, plus the ticketed path: the app reaches the
#   gateway's /healthz; when the relay is up, the gateway's network reaches it and the forwarder's network does not
#   (deploy/host-firewall.sh).
# Usage from the repository root: sh deploy/egress-check.sh [host:port ...]   (default api.deepseek.com:443 1.1.1.1:443)
# Uses secrets/deploy.env for interpolation when present, otherwise throwaway values (CI); no secret is read or printed.
# Safe on a live host: probes run with --rm and --no-deps; nothing is stopped or recreated.
set -eu
cd "$(dirname "$0")/.."
targets=${*:-"api.deepseek.com:443 1.1.1.1:443"}
if [ -f secrets/deploy.env ]; then env_file=secrets/deploy.env; else
  env_file=$(mktemp)
  printf 'PIN_DB_PASSWORD=x\nPIN_APP_DB_PASSWORD=x\nPIN_BOOTSTRAP_PASSWORD=x\nPIN_EXTRACT_TOKEN_SHA256=x\n' > "$env_file"
fi
dc="docker compose --env-file $env_file -f deploy/compose.yml -f deploy/compose.egress-check.yml --profile egress-check"
config=$($dc config --format json)
fail=0
check() { if [ "$1" = ok ]; then echo "ok    $2"; else echo "FAIL  $2"; fail=1; fi; }
# Reads the resolved compose configuration: `query <js expression over c>` prints the result.
# Node comes from the host when it has one (CI, a Mac) and from the app image otherwise (the VPS has no Node).
if command -v node >/dev/null 2>&1; then node_cmd=node; else
  node_cmd="docker run --rm -i --network none --entrypoint node $($dc config --images | grep -- '-app$' | head -n 1)"
fi
query() { echo "$config" | $node_cmd -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const c=JSON.parse(s);console.log($1)})"; }
[ "$(query 'Object.keys(c.services).length>0')" = true ] || { echo 'FAIL  cannot read the compose configuration (no Node on the host and no app image)'; exit 1; }
probe() { $dc run --rm --no-deps "$1" "$2" >/dev/null 2>&1; }
yes_if() { if "$@"; then echo ok; else echo no; fi; }
no_if() { if "$@"; then echo no; else echo ok; fi; }

# 1. Static: the compose definition.
version=$(docker version --format '{{.Server.Version}}')
[ "${version%%.*}" -ge 28 ] && r=ok || r=no
check $r "Docker Engine $version is 28 or later (gateway mode isolated removes the host address from internal networks)"
networks() { query "Object.keys(c.services['$1'].networks||{}).sort().join(',')"; }
for pair in app:probe-app gateway:probe-gateway ingress:probe-ingress; do
  want=$(networks "${pair%%:*}")
  [ -n "$want" ] && [ "$want" = "$(networks "${pair#*:}")" ] && r=ok || r=no
  check $r "${pair#*:} has the ${pair%%:*}'s networks ($(networks "${pair%%:*}"))"
done
open=$(query "Object.keys(c.services.app.networks).filter(n=>!(c.networks[n].internal&&(c.networks[n].driver_opts||{})['com.docker.network.bridge.gateway_mode_ipv4']==='isolated')).join(',')")
[ -z "$open" ] && r=ok || r=no
check $r "every app network is internal and isolated (not: ${open:-none})"
exposed=$(query "['ports','extra_hosts','network_mode'].filter(k=>c.services.app[k]&&Object.keys(c.services.app[k]).length).join(',')")
[ -z "$exposed" ] && r=ok || r=no
check $r "app has no published port, extra host or network mode (has: ${exposed:-none})"
outside=$(query "Object.entries(c.services).flatMap(([s,v])=>Object.keys(v.networks||{}).filter(n=>!c.networks[n].internal).map(n=>s+'@'+n)).filter(x=>!/^(gateway@egress|ingress@edge|probe-gateway@egress|probe-ingress@edge)$/.test(x)).join(',')")
[ -z "$outside" ] && r=ok || r=no
check $r "only the gateway (egress) and the forwarder (edge) have a non-internal network (others: ${outside:-none})"
secrets=$(query "[...(c.services.app.secrets||[]).map(x=>x.source),...Object.keys(c.services.app.environment||{}).filter(k=>/KEY_FILE|CREDENTIAL_FILE/.test(k)&&k!=='PIN_ADMISSION_KEY_FILE'&&k!=='PIN_ANCHOR_KEY_FILE')].join(',')")
echo "$secrets" | grep -Eq '(^|,)(deepseek|spark|provider)' && r=no || r=ok
check $r "app has no provider secret (secrets/env: $secrets)"
relay=$(query "((c.services.gateway.extra_hosts||[]).find(h=>h.startsWith('host.docker.internal'))||'').split(/[=:]/)[1]||''")
relay_port=${PIN_RELAY_PORT:-14000}
[ -n "$relay" ] && r=ok || r=no
check $r "the gateway alone resolves host.docker.internal, to the relay address ${relay:-?}"
# The gateway connects to the relay only inside its allowedNetworks; a changed PIN_RELAY_ADDRESS must be listed there.
allowed=$($node_cmd -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const u=JSON.parse(s).upstreams.find(u=>u.host.startsWith('host.docker.internal'));console.log(u&&u.reach==='private'?(u.allowedNetworks||[]).join(','):'')})" < deploy/gateway/gateway.json)
echo ",$allowed," | grep -q ",$relay/32," && r=ok || r=no
check $r "deploy/gateway/gateway.json lets the relay upstream reach $relay/32 only as a private address (allowedNetworks: ${allowed:-none})"
bridge=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || echo 172.17.0.1)

# 2. Probes on the app's networks, with the gateway's networks as control.
r=$(no_if probe probe-app "ip -4 route | grep -q '^default'")
check $r "app networks have no default route"
for address in "$bridge" "$relay"; do
  r=$(no_if probe probe-app "ip -4 route get $address")
  check $r "app networks have no route to host address $address"
  r=$(no_if probe probe-app "nc -z -w 3 $address $relay_port")
  check $r "app networks cannot reach $address:$relay_port"
done
r=$(yes_if probe probe-gateway "ip -4 route get $relay | grep -q ' dev ' && ! ip -4 route get $relay | grep -q ' via '")
check $r "gateway networks have the relay address $relay on-link (control)"
for target in $targets; do
  host=${target%:*}; port=${target#*:}
  r=$(no_if probe probe-app "nc -z -w 5 $host $port")
  check $r "app networks cannot reach $target"
  r=$(yes_if probe probe-gateway "nc -z -w 5 $host $port")
  check $r "gateway networks reach $target (control)"
done

# 3. Live deployment: the real app container, the ticketed path, and the relay when it is up.
if [ -n "$($dc ps --status running -q app 2>/dev/null)" ]; then
  live=$($dc exec -T app node -e "
    const net=require('node:net');
    const tcp=(h,p)=>new Promise(ok=>{const s=net.connect({host:h,port:p,timeout:3000});const end=v=>{s.destroy();ok(v)};s.on('connect',()=>end(true)).on('error',()=>end(false)).on('timeout',()=>end(false))});
    (async()=>{
      for (const h of ['$bridge','$relay','host.docker.internal']) console.log((await tcp(h,$relay_port))?'no':'ok','app container cannot reach '+h+':$relay_port');
      for (const t of '$targets'.split(' ')) { const [h,p]=t.split(':'); console.log((await tcp(h,+p))?'no':'ok','app container cannot reach '+t); }
      const g=await fetch('http://gateway:8480/healthz').then(r=>r.ok,()=>false);
      console.log(g?'ok':'no','app container reaches the gateway (http://gateway:8480/healthz)');
    })()" 2>&1) || live="no app container check failed to run"
  echo "$live" | while read -r r text; do check "$r" "$text"; done
  echo "$live" | grep -qv '^ok ' && fail=1
  if probe probe-gateway "nc -z -w 3 $relay $relay_port"; then
    check ok "gateway networks reach the relay $relay:$relay_port (control)"
    r=$(no_if probe probe-ingress "nc -z -w 3 $relay $relay_port")
    check $r "forwarder networks cannot reach the relay (deploy/host-firewall.sh installed)"
  else
    echo "skip  relay $relay:$relay_port not listening (DGX tunnel or pin-dgx-bridge down); relay firewall not exercised"
  fi
else
  echo "skip  no running app container: live checks not run"
fi
exit $fail
