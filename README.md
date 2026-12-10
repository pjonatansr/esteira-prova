# esteira-prova

Sandbox privado da prova de ponta a ponta da esteira camada 3 (task `t_12a40025`
do quadro da frota).

Os arquivos `.github/workflows/{review-gates,auto-merge,draft-nudge}.yml` e
`scripts/{auto-merge,draft-nudge}.mjs` são cópias byte a byte dos arquivos do
`Gamer-life/genshin-teams` na branch `wt/esteira-auto-merge`.

Por que este repo existe: `workflow_run` só dispara para workflow que está na
branch padrão. Sem mergear o card no repo real, a única forma de provar que o bot
mergeia sozinho é com os mesmos arquivos num repo onde eles já estão na `main`.
O `ci.yml` daqui é um gate de mentira com o mesmo `name: CI`, só para o
`workflow_run` do `auto-merge` ter o que escutar.

Pode apagar (ou já está arquivado) depois da leitura do card.
