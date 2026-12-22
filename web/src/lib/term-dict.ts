// 终端网页端输入提示词典（静态数据）：整行前缀匹配，条目为完整命令字符串。
// Unix 侧覆盖常用命令及高频子命令；Windows 侧分 cmd.exe 与 PowerShell cmdlet。

export const UNIX_DICT: string[] = [
  // 文件与目录
  "ls", "ls -la", "ls -lh", "ls -l", "cd ", "cd ..", "cd ~", "pwd", "mkdir ", "mkdir -p ", "rm ", "rm -rf ", "rm -f ",
  "cp ", "cp -r ", "mv ", "touch ", "cat ", "less ", "more ", "head ", "head -n ", "tail ", "tail -f ", "tail -n ",
  "find ", "find . -name ", "find . -type f", "find . -type d", "grep ", "grep -r ", "grep -rn ", "grep -i ", "grep -v ",
  "sed ", "sed -i ", "awk ", "sort", "sort -n", "uniq", "wc -l", "wc ", "diff ", "tree", "tree -L 2", "du -sh ", "du -h ",
  "df -h", "stat ", "file ", "ln ", "ln -s ", "chmod ", "chmod +x ", "chmod 755 ", "chown ", "tar -czf ", "tar -xzf ",
  "tar -tf ", "zip -r ", "unzip ", "gzip ", "gunzip", "basename ", "dirname ", "realpath ", "readlink -f ", "xargs ",
  // 查看与编辑
  "nano ", "vim ", "vi ", "code ", "echo ", "echo $PATH", "printf ", "clear", "history", "alias", "unalias ", "env", "printenv",
  "export ", "source ", "which ", "whereis ", "type ", "man ", "info ", "help",
  // 进程与系统
  "ps aux", "ps -ef", "top", "htop", "kill ", "kill -9 ", "killall ", "pkill ", "jobs", "fg", "bg", "nohup ", "screen", "tmux",
  "tmux new -s ", "tmux attach -t ", "tmux ls", "systemctl status ", "systemctl start ", "systemctl stop ", "systemctl restart ",
  "systemctl enable ", "systemctl disable ", "systemctl daemon-reload", "systemctl list-units", "journalctl -u ", "journalctl -f",
  "journalctl -xe", "service ", "uname -a", "hostname", "hostnamectl", "uptime", "free -h", "vmstat", "iostat", "lscpu", "lsblk",
  "mount", "umount ", "id", "whoami", "who", "w", "last", "date", "date +%F", "cal", "crontab -l", "crontab -e", "at ", "sleep ",
  "sudo ", "sudo -i", "su ", "passwd", "useradd ", "usermod ", "groups", "ssh ", "ssh -p ", "ssh -i ", "scp ", "scp -r ",
  "rsync -av ", "rsync -avz ", "sftp ",
  // 网络
  "ping ", "ping -c 4 ", "curl ", "curl -I ", "curl -s ", "curl -X POST ", "curl -H ", "curl -d ", "wget ", "wget -O ",
  "ss -tlnp", "ss -tnlp", "ss -tupn", "netstat -tlnp", "ip a", "ip addr", "ip route", "ifconfig", "dig ", "nslookup ", "host ",
  "traceroute ", "mtr ", "nc ", "nc -vz ", "telnet ", "openssl s_client -connect ", "arp -a", "route -n", "iptables -L",
  "ufw status", "tcpdump -i ", "nmap ", "nmap -p ",
  // git
  "git status", "git add ", "git add .", "git commit -m ", "git commit --amend", "git push", "git push origin ", "git pull",
  "git pull --rebase", "git fetch", "git clone ", "git checkout ", "git checkout -b ", "git switch ", "git branch", "git branch -a",
  "git log", "git log --oneline", "git log --oneline -10", "git diff", "git diff --staged", "git stash", "git stash pop",
  "git merge ", "git rebase ", "git reset --hard ", "git revert ", "git tag", "git remote -v", "git show ", "git blame ",
  // docker
  "docker ps", "docker ps -a", "docker images", "docker logs ", "docker logs -f ", "docker exec -it ", "docker run ", "docker run -d ",
  "docker build -t ", "docker stop ", "docker start ", "docker restart ", "docker rm ", "docker rmi ", "docker pull ", "docker push ",
  "docker inspect ", "docker stats", "docker volume ls", "docker network ls", "docker system df", "docker compose up -d",
  "docker compose down", "docker compose logs -f", "docker compose ps", "docker compose build", "docker compose pull",
  "docker-compose up -d", "docker-compose down", "kubectl get pods", "kubectl get svc", "kubectl logs ", "kubectl describe ",
  // node / 包管理
  "npm install", "npm run ", "npm run dev", "npm run build", "npm start", "npm test", "npm list", "npm outdated",
  "npm update", "npx ", "pnpm install", "pnpm add ", "pnpm run ", "pnpm dev", "pnpm build", "yarn", "yarn add ", "yarn dev",
  "node ", "node -v", "node --version", "deno run ", "bun run ", "python3 ", "python3 -m ", "pip install ", "pip list",
  "pip3 install ", "cargo build", "cargo run", "go build", "go run ", "make", "make install", "cmake ",
  // 包管理器（系统）
  "apt update", "apt upgrade", "apt install ", "apt remove ", "apt search ", "apt list --installed", "dnf install ", "yum install ",
  "pacman -S ", "pacman -Syu", "brew install ", "brew update", "brew list", "snap install ", "flatpak install ",
  // 其他常用
  "openssl rand -hex 32", "openssl rand -base64 32", "md5sum ", "sha256sum ", "base64 ", "jq ", "jq . ", "yq ", "watch ",
  "watch -n 1 ", "timeout ", "time ", "yes", "true", "false", "exit", "logout", "reboot", "shutdown -h now", "ls -la ~/",
  "cd /etc", "cd /var/log", "cd /tmp", "tail -f /var/log/syslog", "dmesg", "dmesg -w", "lsof -i :", "lsof ", "fuser ",
  "env | grep ", "history | grep ", "ps aux | grep ", "cat /etc/os-release", "cat /proc/cpuinfo", "cat /proc/meminfo",
];

export const WINDOWS_CMD_DICT: string[] = [
  "dir", "dir /a", "dir /s", "cd ", "cd ..", "cd \\", "cls", "echo ", "echo %PATH%", "set", "setx ", "path",
  "mkdir ", "md ", "rmdir ", "rmdir /s ", "del ", "del /f ", "erase ", "copy ", "xcopy ", "xcopy /e /i ", "robocopy ",
  "robocopy /e ", "move ", "ren ", "rename ", "type ", "more ", "find ", "findstr ", "findstr /i ", "sort", "tree", "tree /f",
  "attrib ", "attrib +h ", "attrib -h ", "fc ", "comp ", "ipconfig", "ipconfig /all", "ipconfig /flushdns", "ping ", "ping -t ",
  "tracert ", "pathping ", "nslookup ", "netstat -ano", "netstat -an", "net use", "net user", "net start", "net stop ",
  "net share", "net view", "netsh ", "netsh wlan show profiles", "arp -a", "route print", "hostname", "whoami", "whoami /all",
  "systeminfo", "ver", "date /t", "time /t", "tasklist", "tasklist /svc", "taskkill /pid ", "taskkill /im ", "taskkill /f /im ",
  "sc query", "sc start ", "sc stop ", "sc config ", "schtasks /query", "schtasks /run /tn ", "reg query ", "reg add ",
  "regedit", "gpedit.msc", "services.msc", "eventvwr", "msconfig", "control", "explorer ", "start ", "start .", "notepad ",
  "calc", "mspaint", "cmd", "cmd /c ", "powershell", "pwsh", "exit", "help", "assoc", "ftype", "driverquery", "wmic ",
  "chkdsk", "sfc /scannow", "dism /online /cleanup-image /restorehealth", "format ", "diskpart", "vol", "label", "subst ",
  "pushd ", "popd", "title ", "color", "mode", "print ", "shutdown /s /t 0", "shutdown /r /t 0", "shutdown /a", "logoff",
  "curl ", "curl -I ", "tar -tf ", "tar -xzf ", "where ", "where git", "git status", "git pull", "git push", "npm run ",
  "node -v", "python ", "py ", "code ", "winget install ", "winget search ", "winget list", "winget upgrade --all",
  "choco install ", "choco list", "docker ps", "docker compose up -d", "wsl", "wsl --list --verbose", "wsl --install",
];

export const POWERSHELL_DICT: string[] = [
  "Get-ChildItem", "Get-ChildItem -Recurse", "Get-ChildItem -Force", "Get-Location", "Set-Location ", "Get-Item ", "New-Item ",
  "New-Item -ItemType Directory ", "New-Item -ItemType File ", "Remove-Item ", "Remove-Item -Recurse -Force ", "Copy-Item ",
  "Copy-Item -Recurse ", "Move-Item ", "Rename-Item ", "Get-Content ", "Get-Content -Tail 50 ", "Get-Content -Wait ",
  "Set-Content ", "Add-Content ", "Out-File ", "Select-String ", "Select-String -Pattern ", "Get-Command ", "Get-Help ",
  "Get-Help -Full", "Get-Alias", "Get-History", "Clear-Host", "Get-Date", "Get-Date -Format ", "Get-Process",
  "Stop-Process -Name ", "Stop-Process -Id ", "Start-Process ", "Get-Service", "Start-Service ", "Stop-Service ",
  "Restart-Service ", "Get-EventLog ", "Get-WinEvent ", "Get-ComputerInfo", "Get-CimInstance ", "Get-WmiObject ",
  "Get-NetIPAddress", "Get-NetTCPConnection", "Get-NetAdapter", "Test-NetConnection ", "Test-NetConnection -Port ",
  "Test-Connection ", "Resolve-DnsName ", "Get-DnsClientCache", "Clear-DnsClientCache", "Get-NetFirewallRule",
  "Get-LocalUser", "Get-LocalGroup", "Get-Item Env:Path", "$env:PATH", "$env:",
  "Get-Variable", "Get-Module", "Get-Module -ListAvailable", "Import-Module ", "Install-Module ", "Get-Package",
  "Get-ExecutionPolicy", "Set-ExecutionPolicy RemoteSigned", "Get-PSDrive", "Get-Volume", "Get-Disk", "Get-Partition",
  "Get-ScheduledTask", "Start-ScheduledTask ", "Get-Job", "Start-Job ", "Receive-Job ",
  "Get-ItemProperty ", "Get-ItemProperty HKLM:\\", "New-ItemProperty ", "Set-ItemProperty ", "Get-ChildItem HKLM:\\",
  "Invoke-WebRequest ", "Invoke-WebRequest -Uri ", "Invoke-RestMethod ", "Invoke-Expression ", "Invoke-Command ",
  "Enter-PSSession ", "New-PSSession ", "Get-PSSession", "Start-Transcript", "Stop-Transcript", "Get-Clipboard",
  "Set-Clipboard ", "Write-Host ", "Write-Output ", "Write-Error ", "Read-Host ", "Measure-Object", "Sort-Object",
  "Where-Object ", "ForEach-Object ", "Select-Object ", "Select-Object -First ", "Format-Table", "Format-List",
  "ConvertTo-Json", "ConvertFrom-Json", "Export-Csv ", "Import-Csv ", "Get-FileHash ", "Get-AuthenticodeSignature ",
  "Compress-Archive ", "Expand-Archive ", "Start-Sleep ", "Get-Random", "Get-Uptime", "[Environment]::OSVersion",
];

/* 扩充词典（用户 2026-12-06：提示要全，Bash 为主，兼顾 cmd/PowerShell）。 */
export const UNIX_DICT_EXTRA: string[] = [
  // Bash 内建与语法
  "cd -", "pushd ", "popd", "dirs", "dirs -v", "echo -e ", "echo -n ", "printf '%s\\n' ", "printf -v ",
  "read ", "read -r ", "read -p ", "read -rp ", "readarray -t ", "mapfile -t ", "test ", "[ ", "[[ ",
  "for item in ", "for file in *.txt; do ", "while IFS= read -r line; do ", "if [ -f ", "if [ -d ", "if [[ -n ",
  "case ", "function ", "local ", "declare -A ", "declare -a ", "declare -p ", "let ", "(( ", "shift", "getopts ",
  "trap ", "trap -l", "umask", "ulimit -a", "ulimit -n ", "set -e", "set -u", "set -x", "set +x", "set -o pipefail",
  "set -euo pipefail", "shopt -s ", "shopt -u ", "shopt -p", "bind ", "complete ", "compgen ", "fc ", "disown", "wait",
  "wait -n", "exec ", "eval ", "command -v ", "command -V ", "type -a ", "builtin ", "enable ", "hash -r", "times",
  "caller", "coproc ", "select ", "until ", "done", "fi", "esac", "bash ", "bash -c ", "bash -n ", "bash -x ", "bash --version",
  "source ~/.bashrc", "bash -l", "jobs -l", "jobs -p", "history -c", "history -a", "alias -p",
  "export PATH=$PATH:", "export EDITOR=", "export LANG=", "export LC_ALL=", "export http_proxy=", "export https_proxy=",
  "export no_proxy=", "unset ", "readonly ", "typeset ", "echo $?", "echo $$", "echo $HOME", "echo $USER", "echo $SHELL",
  // 文件与目录进阶
  "ls -a", "ls -A", "ls -lt", "ls -ltr", "ls -lah", "ls -la --color=auto", "ls -1", "ls -R", "ls -d */", "ls -ld ",
  "mkdir -pv ", "rmdir ", "rm -rf ./", "rm -i ", "rm -r ", "rm -- ", "cp -a ", "cp -rv ", "cp -u ", "cp -p ", "cp -i ",
  "mv -v ", "mv -i ", "mv -n ", "install -m 755 ", "touch -t ", "stat -c ", "file -b ", "readlink ", "truncate -s ", "split -l ",
  "csplit ", "dd if=", "dd if=/dev/zero of=", "dd bs=1M count=", "mkfifo ", "mknod ", "shred ", "wipefs ", "sync",
  "find . -type f -name ", "find . -type f -mtime -7", "find . -type f -size +100M", "find . -empty", "find . -perm ",
  "find . -iname ", "find . -name '*.log' -delete", "find . -type f -exec ", "find . -type f -print0",
  "find . -maxdepth 2", "find . -maxdepth 1 -type ", "find / -name ", "locate ", "updatedb",
  "grep -E ", "grep -F ", "grep -c ", "grep -l ", "grep -n ", "grep -o ", "grep -q ", "grep -R ", "grep -m ",
  "grep -A 3 ", "grep -B 3 ", "grep -C 3 ", "grep -w ", "grep --color=auto ", "grep -r --include=", "egrep ", "fgrep ",
  "rg ", "rg -n ", "rg -i ", "rg -l ", "rg -g ", "rg -F ", "rg -C 3 ", "rg --files", "rg --hidden ", "rg --no-ignore ",
  "ag ", "ack ", "sed -n ", "sed -n '1,20p' ", "sed 's/", "sed -i 's/", "sed -E ", "sed -e ",
  "awk '{print $1}' ", "awk -F: '{print $1}' ", "awk 'NR==1' ", "awk '{sum+=$1} END {print sum}' ",
  "cut -d: -f1 ", "cut -c1-10 ", "paste ", "join ", "comm ", "expand ", "unexpand ", "fold -w 80 ", "fmt ", "nl ", "od -c ",
  "xxd ", "hexdump -C ", "strings ", "rev ", "tac ", "shuf ", "seq 1 ", "seq -w 1 ", "yes | ", "head -c ", "tail -c ",
  "tail -n +2 ", "sort -k2 -n", "sort -k2,2n ", "sort -u", "sort -r", "sort -nr", "uniq -c", "uniq -d", "uniq -u",
  "tr 'a-z' 'A-Z'", "tr -d ", "tr -s ", "col -b", "column -t", "column -s , -t", "wc -c", "wc -w",
  "diff -u ", "cmp ", "tee ", "tee -a ", "dos2unix ", "unix2dos ", "iconv -f ", "patch -p1 ",
  // 权限与用户
  "chmod -R ", "chmod 644 ", "chmod 600 ", "chmod 700 ", "chmod u+x ", "chmod g+w ", "chmod o-r ", "chown -R ",
  "chgrp ", "getfacl ", "setfacl ", "umask 022", "id -u", "id -g", "userdel ", "groupadd ", "groupdel ",
  "usermod -aG ", "usermod -s ", "chage -l ", "visudo", "sudo -l", "sudo -u ", "sudo !!", "su -",
  "who -b", "lastlog", "finger ", "getent passwd", "getent group", "getent hosts ", "newgrp ",
  // 进程与服务
  "ps aux --sort=-%mem", "ps aux --sort=-%cpu", "ps -eo pid,ppid,cmd,%mem,%cpu --sort=-%mem", "pgrep ", "pgrep -af ",
  "pkill -f ", "kill -TERM ", "kill -HUP ", "kill -STOP ", "kill -CONT ", "kill -0 ", "renice ", "nice -n 10 ",
  "ps -p ", "ps -o pid,ppid,stat,cmd -p ", "pgrep -x ", "kill -l", "kill -INT ", "lsof -p ", "lsof -nP -iTCP -sTCP:LISTEN",
  "ionice ", "timeout 10 ", "stdbuf -oL ", "setsid ", "daemonize ", "systemctl --failed", "systemctl list-timers",
  "systemctl list-unit-files", "systemctl list-units --type=service", "systemctl list-units --state=failed", "systemctl reload ",
  "systemctl reload-or-restart ", "systemctl reset-failed ", "systemctl enable --now ", "systemctl disable --now ",
  "systemctl cat ", "systemctl edit ", "systemctl mask ", "systemctl unmask ", "systemctl is-active ", "systemctl is-enabled ",
  "systemctl show ", "systemctl --user status ", "systemctl --user restart ", "systemctl --user enable --now ",
  "systemctl --user daemon-reload", "systemctl --user list-units", "systemd-analyze blame", "systemd-analyze critical-chain",
  "journalctl", "journalctl --since ", "journalctl --since today", "journalctl --since '1 hour ago'", "journalctl --user -u ",
  "journalctl -fu ", "journalctl -n 100", "journalctl --no-pager", "journalctl -p err", "journalctl -b", "journalctl -b -1",
  "journalctl -k", "journalctl --list-boots", "journalctl --disk-usage", "journalctl --vacuum-time=7d", "dmesg -T",
  "loginctl ", "timedatectl", "localectl", "busctl ", "coredumpctl ", "sysctl ", "sysctl -a", "sysctl -n ",
  "resolvectl status", "resolvectl query ", "networkctl status", "networkctl list",
  "top -o %MEM", "htop -u ", "atop", "glances", "nmon", "pidstat ", "mpstat ", "sar ", "dstat", "iotop", "iftop",
  "nethogs", "bmon", "strace ", "strace -p ", "ltrace ", "perf top", "gdb ", "valgrind ", "ldd ", "nm ", "objdump -d ",
  "readelf -h ", "size ", "strip ", "addr2line ",
  // 磁盘与文件系统
  "df -Th", "df -i", "du -sh *", "du -sh .[!.]*", "du -h --max-depth=1 ", "du -ah ", "ncdu", "ncdu -x ", "lsblk -f",
  "blkid", "fdisk -l", "parted -l", "mount -o remount,rw ", "mount --bind ", "umount -l ", "findmnt", "fstab",
  "cat /etc/fstab", "mkfs.ext4 ", "mkfs.xfs ", "fsck ", "tune2fs ", "resize2fs ", "xfs_growfs ", "btrfs ", "zfs list",
  "lvm ", "pvdisplay", "vgdisplay", "lvdisplay", "mdadm --detail ", "smartctl -a ", "hdparm -t ", "fio ", "ioping ",
  "lsusb", "lspci", "lshw", "dmidecode", "inxi -Fxz", "sensors", "acpi -b", "powertop", "tlp-stat",
  // 网络进阶
  "curl -v ", "curl -L ", "curl -o ", "curl -O ", "curl -u ", "curl --data ", "curl -F ", "curl -k ", "curl --resolve ",
  "curl -fsSL ", "curl --max-time ", "curl --connect-timeout ", "curl --data-urlencode ", "curl -D - ",
  "curl -X GET ", "curl -X PUT ", "curl -X PATCH ", "curl -X DELETE ", "curl -H 'Content-Type: application/json' ",
  "curl -w '%{http_code}\\n' ", "curl -sI ", "wget -qO- ", "wget -c ", "wget -r ", "wget --mirror ", "aria2c ", "axel ",
  "ss -tlnp | grep ", "ss -lunp", "ss -s", "ss -i", "ip -br a", "ip -br link", "ip -4 addr", "ip -6 addr",
  "ip link show", "ip link set ", "ip addr show ", "ip addr add ", "ip route get ", "ip route add ", "ip route del ",
  "ip neigh", "ip rule", "nmcli ", "nmcli device status", "nmcli connection show", "iwconfig", "iw dev", "ethtool ", "mii-tool ",
  "ping6 ", "ping -4 ", "ping -6 ", "ping -c 4 -i 0.2 ", "traceroute -n ", "fping ", "hping3 ", "nping ",
  "dig +short ", "dig +trace ", "dig +noall +answer ", "dig -x ", "dig @8.8.8.8 ", "dig AAAA ", "dig TXT ",
  "nslookup -type=mx ", "host -t txt ", "whois ", "openssl x509 -in ", "openssl req -newkey ",
  "openssl genrsa -out ", "openssl dgst -sha256 ", "openssl enc -aes-256-cbc ", "openssl verify ", "certbot ",
  "certbot certonly ", "ssh-keygen", "ssh-keygen -t ed25519", "ssh-keygen -t rsa -b 4096", "ssh-copy-id ",
  "ssh -L ", "ssh -R ", "ssh -D ", "ssh -J ", "ssh -v ", "ssh -G ", "scp -P ", "rsync -av --dry-run ", "mosh ", "et ",
  "nc -l ", "nc -l -p ", "socat ", "iperf3 -s", "iperf3 -c ", "speedtest", "speedtest-cli", "mtr --report ",
  "tcpdump -nn ", "tcpdump -i any port ", "tcpdump -w ", "tshark ", "wireshark", "iptables -L -n -v", "iptables -A ",
  "iptables -t nat -L", "nft list ruleset", "ufw allow ", "ufw deny ", "ufw delete ", "firewall-cmd --list-all",
  "firewall-cmd --add-port=", "fail2ban-client status", "fail2ban-client status sshd",
  // 压缩与归档
  "tar -cf ", "tar -xf ", "tar -czvf ", "tar -xzvf ", "tar -xvf ", "tar -cjf ", "tar -xjf ", "tar -cJf ", "tar -xJf ", "tar --zstd -cf ",
  "zip -er ", "unzip -l ", "unzip -o ", "7z a ", "7z x ", "7z l ", "rar a ", "unrar x ", "gzip -k ", "gzip -d ",
  "bzip2 ", "xz ", "zstd ", "lz4 ", "pigz ", "bsdtar ",
  // git 进阶
  "git init", "git config --global user.name ", "git config --global user.email ", "git config --list", "git config --get ",
  "git status -sb", "git status --short", "git status --porcelain", "git add -A", "git add -p", "git commit -am ",
  "git commit --amend --no-edit", "git commit --no-verify", "git push -u origin ", "git push --force-with-lease", "git push --tags",
  "git pull --ff-only", "git pull origin ", "git fetch --all --prune", "git fetch --prune", "git fetch origin ",
  "git clone --depth 1 ", "git clone --recurse-submodules ", "git branch -d ", "git branch -D ", "git branch -m ",
  "git switch -c ", "git switch -", "git switch --detach ", "git checkout -- ", "git checkout HEAD~1", "git restore ",
  "git restore --staged ", "git reset HEAD ", "git reset --soft HEAD~1", "git reset --mixed HEAD~1", "git clean -fd",
  "git clean -nd", "git clean -fdx", "git log --graph --oneline --all", "git log --decorate --oneline -n ",
  "git log -p ", "git log --stat", "git log --since='1 week ago'", "git log --follow -- ",
  "git diff HEAD", "git diff --name-only", "git diff --name-status", "git diff --stat", "git diff --cached",
  "git diff --check", "git diff -- ", "git show --stat ", "git stash list", "git stash push -m ", "git stash push -u",
  "git stash apply", "git stash drop", "git stash show -p", "git merge --no-ff ", "git merge --squash ", "git merge --abort",
  "git rebase -i HEAD~", "git rebase --onto ", "git rebase --continue", "git rebase --skip", "git rebase --abort",
  "git cherry-pick ", "git cherry-pick --abort", "git bisect start", "git revert --no-edit ", "git tag -a ", "git tag -d ",
  "git remote add ", "git remote remove ", "git remote show ", "git remote set-url ", "git submodule status",
  "git submodule update --init", "git submodule update --init --recursive", "git worktree add ", "git worktree list",
  "git worktree remove ", "git reflog", "git fsck", "git gc", "git count-objects -vH",
  "git rev-parse HEAD", "git describe --tags", "git shortlog -sn", "git blame -L ", "git grep ", "git archive ",
  "gh ", "gh pr create", "gh pr list", "gh issue list", "gh repo clone ", "glab ",
  // docker / k8s 进阶
  "docker ps --format ", "docker images --format ", "docker logs --tail 100 ", "docker logs --since 1h ",
  "docker exec ", "docker run --rm ", "docker run -it ", "docker run -p ", "docker run -v ", "docker run --name ",
  "docker run --env-file ", "docker build .", "docker build --no-cache -t ", "docker buildx ls", "docker buildx build -t ",
  "docker cp ", "docker commit ", "docker tag ", "docker save -o ", "docker load -i ", "docker image ls", "docker container ls",
  "docker volume create ", "docker volume rm ", "docker volume prune", "docker network create ", "docker network inspect ",
  "docker system prune", "docker system prune -a --volumes", "docker builder prune", "docker history ", "docker port ",
  "docker top ", "docker events", "docker network connect ", "docker compose up ", "docker compose up --build",
  "docker compose up -d --build", "docker compose down --remove-orphans", "docker compose restart ", "docker compose exec ",
  "docker compose run ", "docker compose config", "docker compose stop", "docker compose start", "docker compose ls",
  "docker compose ps -a", "docker compose logs --tail 100 ", "docker compose build --no-cache", "docker compose version",
  "docker compose -f ", "docker compose --profile ", "docker compose top", "docker compose watch",
  "kubectl get nodes", "kubectl get pods -A", "kubectl get pods -o wide", "kubectl get pods -n ", "kubectl get pods -l ",
  "kubectl get pods -w", "kubectl get deploy", "kubectl get deployments -A", "kubectl get svc -A", "kubectl get svc -n ",
  "kubectl get ingress", "kubectl get namespaces", "kubectl get all -A", "kubectl get configmaps", "kubectl get endpoints",
  "kubectl get daemonsets", "kubectl get statefulsets", "kubectl get jobs", "kubectl get cronjobs", "kubectl get pvc",
  "kubectl get events --sort-by=.lastTimestamp", "kubectl apply -f ", "kubectl apply -k ", "kubectl diff -f ",
  "kubectl delete -f ", "kubectl delete pod ", "kubectl logs -f ", "kubectl logs --previous ", "kubectl logs --tail=100 ",
  "kubectl logs --all-containers ", "kubectl logs -n ", "kubectl exec -it ", "kubectl exec -n ", "kubectl describe pod ",
  "kubectl describe node ", "kubectl describe service ", "kubectl describe deployment ", "kubectl rollout status ",
  "kubectl rollout restart ", "kubectl rollout undo ", "kubectl rollout history ", "kubectl scale ", "kubectl top pods",
  "kubectl top nodes", "kubectl config current-context", "kubectl config use-context ", "kubectl config get-contexts",
  "kubectl config view --minify", "kubectl config set-context --current --namespace=", "kubectl create namespace ",
  "kubectl create configmap ", "kubectl wait --for=condition=Ready ", "kubectl set image ", "kubectl auth can-i ",
  "kubectl cluster-info", "kubectl version --client", "kubectl port-forward ", "kubectl cp ", "kubectl edit ",
  "kubectl explain ", "kubectl api-resources", "helm list", "helm install ", "helm upgrade ", "helm upgrade --install ",
  "helm uninstall ", "helm repo add ", "helm repo update", "helm template ", "helm status ", "helm history ", "helm rollback ",
  "k9s", "kubectx ", "kubens ", "minikube start", "kind create cluster", "terraform init", "terraform plan",
  "terraform apply", "terraform destroy", "terraform fmt", "terraform validate", "ansible ", "ansible-playbook ",
  "ansible-vault ", "vagrant up", "vagrant ssh", "vagrant halt",
  // 开发工具链
  "node --inspect ", "npm ci", "npm audit", "npm audit fix", "npm link", "npm publish", "npm version ", "npm cache clean --force",
  "npx tsc --noEmit", "npx eslint ", "npx prettier --write ", "pnpm install --frozen-lockfile", "pnpm add -D ",
  "pnpm remove ", "pnpm update", "pnpm dlx ", "yarn install", "yarn add -D ", "yarn remove ", "yarn workspaces ",
  "bun install", "bun add ", "bunx ", "deno task ", "deno fmt", "deno lint", "python3 -m venv ", "python3 -m pip install ",
  "python3 -m http.server ", "python3 -m json.tool", "pip install -r requirements.txt", "pip freeze > requirements.txt",
  "pip uninstall ", "pip show ", "poetry install", "poetry add ", "uv pip install ", "uv run ", "conda activate ",
  "cargo build --release", "cargo test", "cargo clippy", "cargo fmt", "cargo add ", "cargo update", "rustup update",
  "go mod tidy", "go mod init ", "go test ./...", "go vet ./...", "go fmt ./...", "go get ", "go env",
  "javac ", "java -jar ", "mvn clean install", "mvn test", "gradle build", "gradle test", "dotnet build", "dotnet run",
  "dotnet test", "gcc ", "gcc -O2 -o ", "g++ ", "clang ", "make -j", "make clean", "cmake -B build", "cmake --build build",
  "ninja", "bazel build ", "meson setup ", "ninja -C build", "php -v", "composer install", "composer require ",
  "ruby -v", "gem install ", "bundle install", "rails server", "lua ", "perl ", "Rscript ",
  // 数据库客户端
  "mysql -u ", "mysql -h ", "mysqldump ", "psql ", "psql -h ", "pg_dump ", "pg_restore ", "sqlite3 ", "redis-cli",
  "redis-cli ping", "redis-cli --scan --pattern ", "mongosh ", "mongo ", "clickhouse-client", "duckdb ",
  // 包管理进阶
  "apt-cache search ", "apt-cache policy ", "apt-get update", "apt-get install -y ", "apt autoremove", "apt purge ",
  "apt show ", "apt depends ", "dpkg -i ", "dpkg -l | grep ", "dpkg -L ", "dnf update", "dnf search ", "dnf remove ",
  "rpm -qa | grep ", "rpm -ivh ", "yum update", "pacman -Ss ", "pacman -R ", "pacman -Q ", "yay -S ", "paru -S ",
  "brew install --cask ", "brew upgrade", "brew uninstall ", "brew services list", "brew services restart ",
  "snap list", "snap remove ", "flatpak list", "flatpak update", "apk add ", "apk update", "emerge ",
  // 编辑器与查看
  "less +F ", "less -N ", "bat ", "batcat ", "highlight ", "glow ", "mdcat ", "jq -r ", "jq -c ", "jq -e ", "jq -s ",
  "jq '.[]' ", "jq 'keys' ", "yq '.' ", "yq -i ", "xmllint --format ", "python3 -c ", "node -e ", "perl -pe ", "ruby -e ",
  // 定时与日志
  "crontab -u ", "systemctl list-timers --all", "atq", "atrm ", "tail -f /var/log/messages", "tail -f /var/log/auth.log",
  "tail -f /var/log/nginx/access.log", "tail -f /var/log/nginx/error.log", "grep -r 'error' /var/log/",
  "logrotate -d ", "rsyslogd", "logger ",
  // Web 服务
  "nginx -t", "nginx -s reload", "nginx -V", "apachectl configtest", "apachectl restart", "caddy run", "caddy reload",
  "python3 -m http.server 8000", "npx serve ", "php -S localhost:8000", "hugo server", "jekyll serve",
  // 其他高频
  "clear && ls", "ls -la && pwd", "history | tail -20", "!!", "!$", "cd !$", "mkdir -p $_", "echo {1..10}",
  "echo {a..z}", "touch file{1..5}.txt", "cp file{,.bak}", "mv file.{txt,md}", "diff <(ls a) <(ls b)",
  "comm -12 <(sort a) <(sort b)", "while true; do ", "watch -n 2 'ls -la'", "xargs -0 ", "xargs -I {} ", "xargs -n ", "xargs -P 4 ",
  "parallel ", "pv ", "dialog ", "whiptail ", "fzf", "fzf --preview ", "fd ", "fd -e ", "broot", "ranger", "nnn",
  "lf", "mc", "vifm", "zoxide ", "z ", "atuin ", "starship ", "neofetch", "fastfetch", "screenfetch", "cmatrix",
  "sl", "cowsay ", "figlet ", "toilet ", "lolcat", "fortune", "cal -3", "ncal", "bc", "bc -l", "dc", "units ",
];

export const WINDOWS_CMD_DICT_EXTRA: string[] = [
  "dir /b", "dir /s /b", "dir /a:d", "dir /a:-d", "dir /o:d", "dir /o:-d", "dir /o:s", "dir /p", "dir /w",
  "cd /d ", "cd /d %USERPROFILE%", "rmdir /s /q ", "del /s /q ", "del /a ", "copy /y ", "xcopy /s /e /h ",
  "robocopy /mir ", "robocopy /mt:8 ", "robocopy /l ", "move /y ", "find /c ", "find /i ", "findstr /s /i ",
  "findstr /r ", "findstr /n ", "findstr /v ", "findstr /c:", "sort /r", "more < ", "tree /a", "attrib /s ",
  "icacls ", "icacls /grant ", "takeown /f ", "cacls ", "compact ", "cipher /e ", "expand ", "makecab ",
  "ipconfig /release", "ipconfig /renew", "ipconfig /displaydns", "ipconfig /registerdns", "ping -n 4 ", "ping -a ",
  "ping -4 ", "ping -6 ", "tracert -d ", "tracert -h ", "netstat -ab", "netstat -s", "netstat -r", "netstat -n -p TCP",
  "net use /delete ", "net user /domain", "net localgroup ",
  "net session", "net statistics", "net time", "netsh interface ip show config", "netsh advfirewall show allprofiles",
  "netsh advfirewall firewall add rule ", "netsh interface show interface", "netsh interface ipv4 show interfaces",
  "netsh wlan show interfaces", "netsh wlan show drivers", "netsh wlan connect ", "arp -d ", "route print -4",
  "route print -6", "route add ", "route delete ", "getmac", "nbtstat -n", "nslookup -type=mx ", "nslookup -type=txt ",
  "tasklist /v", "tasklist /fi ", "tasklist /fo csv", "taskkill /t /im ", "taskkill /f /pid ", "sc qc ", "sc queryex ",
  "sc query type= service", "sc sdshow ", "sc failure ", "sc delete ", "schtasks /create ", "schtasks /change /tn ",
  "schtasks /query /fo LIST /v", "schtasks /delete ", "schtasks /end ", "reg query HKLM\\", "reg query HKCU\\",
  "reg export ", "reg import ", "reg delete ", "regsvr32 ", "rundll32 ", "msiexec /i ", "msiexec /x ",
  "dism /online /get-features", "dism /online /cleanup-image /scanhealth", "sfc /verifyonly", "systeminfo /fo list",
  "chkdsk /f", "chkdsk /r", "defrag ", "format /fs:ntfs ", "fsutil ", "diskpart /s ",
  "powercfg /list", "powercfg /a", "powercfg /batteryreport", "powercfg /energy", "powercfg /h ", "shutdown /l",
  "shutdown /h", "shutdown /s /t ", "shutdown /r /t ", "tsdiscon", "quser", "qwinsta", "query user", "msg ",
  "mstsc ", "mstsc /v:", "winrs ", "psexec ",
  "where /r ", "where /q ", "assoc .txt", "ftype txtfile", "setx /m ", "set /p ", "set /a ", "echo %CD%",
  "echo %DATE% %TIME%", "echo %RANDOM%", "echo %ERRORLEVEL%", "echo %USERPROFILE%", "echo %TEMP%", "@echo off",
  "setlocal EnableDelayedExpansion", "setlocal EnableExtensions", "endlocal", "exit /b", "call ", "goto ",
  "if exist ", "if not exist ", "if defined ", "if errorlevel ", "for %i in ", "for /f ", "for /r ", "for /d ",
  "for /l ", "shift", "pause", "rem ", "color 0a", "prompt ", "doskey /history", "doskey /macros", "clip", "clip < ",
  "sort < ", "fc /b ", "print /d:", "mode con", "chcp", "chcp 65001", "gpresult /r", "gpupdate /force", "rsop",
  "eventcreate ", "wevtutil ", "wevtutil el", "wevtutil qe System /c:20 /rd:true /f:text", "auditpol ", "secedit ",
  "certutil ", "certutil -hashfile ", "bitsadmin ",
  "curl -o ", "curl -L ", "tar -czf ", "ssh ", "scp ", "sftp ", "ftp ", "telnet ", "winget show ",
  "winget list --id ", "winget install --exact --id ", "winget upgrade ", "winget uninstall ", "winget source list",
  "choco upgrade ", "choco uninstall ", "scoop install ", "scoop update", "docker ps -a", "docker images",
  "docker logs -f ", "docker exec -it ", "docker compose down", "git add .", "git commit -m ", "git clone ",
  "git log --oneline", "kubectl get pods", "npm install", "npm run dev", "pnpm install", "yarn", "node ",
  "python -m ", "py -m ", "pip install ", "code .", "wsl -d ", "wsl --status", "wsl --list --running", "wsl --update",
  "wsl --shutdown", "wsl --terminate ", "wsl --export ", "wsl --import ", "wsl --set-default ", "wsl --set-default-version ",
  "powershell -Command ", "powershell -File ", "pwsh -Command ", "cmd /k ", "start /b ", "start /wait ",
  "explorer .", "explorer /select,", "regedit /s ", "control panel", "devmgmt.msc",
  "diskmgmt.msc", "compmgmt.msc", "lusrmgr.msc", "secpol.msc", "wf.msc", "taskschd.msc", "perfmon",
  "resmon", "msinfo32", "dxdiag", "cleanmgr", "dfrgui", "optionalfeatures", "appwiz.cpl", "ncpa.cpl",
  "sysdm.cpl", "inetcpl.cpl", "firewall.cpl", "main.cpl", "desk.cpl", "timedate.cpl", "intl.cpl",
];

export const POWERSHELL_DICT_EXTRA: string[] = [
  "Get-ChildItem -Path ", "Get-ChildItem -Filter ", "Get-ChildItem -Recurse -Include ", "Get-ChildItem Env:",
  "Set-Location ..", "Set-Location -Path ", "Set-Location $HOME", "Push-Location ", "Pop-Location", "Get-Location -Stack",
  "Get-ChildItem -Directory", "Get-ChildItem -File", "Get-ChildItem -Hidden", "Get-ChildItem -Name",
  "Test-Path ", "Test-Path -PathType Container ", "Join-Path ", "Split-Path -Parent ", "Resolve-Path ", "New-TemporaryFile",
  "Get-ItemProperty -Path ", "Set-ItemProperty -Path ", "New-ItemProperty -PropertyType ", "Remove-ItemProperty ",
  "New-Item -Path ", "Remove-Item -Path ", "Copy-Item -Path ", "Move-Item -Path ", "Rename-Item -NewName ",
  "Get-Content -Raw ", "Get-Content -Encoding utf8 ", "Get-Content -TotalCount ", "Get-Content -LiteralPath ",
  "Set-Content -Encoding utf8 ", "Add-Content -Value ", "Clear-Content ", "Out-File -Encoding utf8 ", "Out-File -Append ",
  "Out-String", "Out-GridView", "Out-Null", "Tee-Object ", "Format-Hex -Path ",
  "Select-String -Path ", "Select-String -CaseSensitive ", "Get-Command -Module ", "Get-Command -Syntax ",
  "Get-Command -CommandType Cmdlet", "Get-Help -Examples ", "Get-Help -Detailed ", "Get-Help -Online ", "Update-Help",
  "Get-Alias -Definition ", "New-Alias ", "Get-History -Count ", "Invoke-History ", "Clear-History", "Get-Date -UFormat ",
  "Set-Date ", "Get-Variable -Name ", "Set-Variable -Name ", "Remove-Variable -Name ", "Get-PSReadLineOption",
  "Get-PSReadLineKeyHandler", "Set-PSReadLineOption -PredictionSource History", "Get-Error",
  "Get-Process -Name ", "Get-Process | Sort-Object CPU -Descending", "Stop-Process -Force ",
  "Start-Process -FilePath ", "Start-Process -Verb RunAs ", "Wait-Process ", "Debug-Process ",
  "Get-Service -Name ", "Get-Service -DisplayName ", "Get-Service | Where-Object Status -eq Running",
  "Set-Service ", "New-Service ", "Restart-Service -Name ", "Suspend-Service ", "Resume-Service ",
  "Get-EventLog -LogName System -Newest ", "Get-WinEvent -LogName ", "Get-WinEvent -LogName System -MaxEvents 20",
  "Get-WinEvent -ListLog ", "Get-WinEvent -FilterHashtable ", "New-EventLog ", "Write-EventLog ", "Get-Counter -ListSet ",
  "Get-ComputerInfo -Property ", "Get-ComputerInfo | Select-Object ", "Get-CimClass -ClassName ",
  "Get-CimInstance -ClassName ", "New-CimSession -ComputerName ", "Remove-CimSession ", "Get-CimInstance Win32_OperatingSystem",
  "Get-CimInstance Win32_Processor", "Get-CimInstance Win32_PhysicalMemory", "Get-CimInstance Win32_LogicalDisk",
  "Get-CimInstance Win32_Service", "Get-CimInstance Win32_NetworkAdapterConfiguration",
  "Get-NetIPConfiguration", "Get-NetRoute", "Get-NetNeighbor", "New-NetIPAddress ", "Remove-NetIPAddress ",
  "Get-DnsClientServerAddress", "Set-DnsClientServerAddress ", "Test-NetConnection -ComputerName ",
  "Test-NetConnection -InformationLevel Detailed ", "Test-Connection -Count 4 ", "Resolve-DnsName -Type ",
  "Find-NetRoute -RemoteIPAddress ", "Get-NetTCPConnection -State Listen", "Get-NetTCPConnection -LocalPort ",
  "Get-NetUDPEndpoint", "Get-NetAdapter -Physical", "Get-NetFirewallProfile", "Get-NetFirewallRule -DisplayName ",
  "New-NetFirewallRule ", "Enable-NetFirewallRule ", "Disable-NetFirewallRule ", "Get-SmbShare", "Get-SmbMapping",
  "Get-LocalUser -Name ", "New-LocalUser ", "Remove-LocalUser ", "Add-LocalGroupMember ", "Get-LocalGroupMember ",
  "Get-Credential", "Get-ExecutionPolicy -List", "Set-ExecutionPolicy -Scope CurrentUser ",
  "Get-PSProvider", "Get-PSDrive -PSProvider FileSystem", "New-PSDrive ", "Remove-PSDrive ",
  "Get-Volume | Format-Table", "Get-Disk | Format-Table", "Initialize-Disk ", "New-Partition ",
  "Format-Volume ", "Get-Partition | Format-Table", "Resize-Partition ", "Get-StoragePool",
  "Get-ScheduledTask -TaskName ", "Register-ScheduledTask ", "Unregister-ScheduledTask ",
  "Enable-ScheduledTask ", "Disable-ScheduledTask ", "Get-ScheduledTaskInfo ",
  "Get-Job -State ", "Start-Job -ScriptBlock ", "Wait-Job ", "Stop-Job ", "Remove-Job ",
  "Invoke-WebRequest -Method Post ", "Invoke-WebRequest -OutFile ", "Invoke-RestMethod -Uri ", "Invoke-RestMethod -Method Get ",
  "Invoke-RestMethod -Method Post ", "Invoke-RestMethod -Headers ", "Invoke-Command -ComputerName ",
  "Invoke-Command -ScriptBlock ", "Enter-PSSession -ComputerName ", "New-PSSession -ComputerName ",
  "Remove-PSSession ", "Get-PSSessionConfiguration", "Enable-PSRemoting", "Test-WSMan ",
  "Get-Clipboard -Format ", "Set-Clipboard -Value ", "Write-Host -ForegroundColor ", "Write-Warning ",
  "Write-Verbose ", "Write-Debug ", "Write-Information ", "Write-Progress ", "Read-Host -Prompt ",
  "Read-Host -AsSecureString", "Measure-Object -Property ", "Measure-Command ", "Sort-Object -Property ",
  "Sort-Object -Descending", "Group-Object ", "Compare-Object ", "Get-Member", "Where-Object -Property ",
  "Where-Object { $_ -like ", "ForEach-Object { $_ }", "ForEach-Object -Parallel ", "Select-Object -Property ",
  "Select-Object -ExpandProperty ", "Select-Object -Last ", "Select-Object -Unique", "Format-Table -AutoSize",
  "Format-List -Property ", "Format-Wide ", "ConvertTo-Json -Depth ", "ConvertFrom-Json -AsHashtable",
  "ConvertTo-Csv", "ConvertFrom-Csv", "ConvertTo-Html", "ConvertFrom-StringData ", "Export-Clixml ", "Import-Clixml ",
  "Get-FileHash -Algorithm SHA256 ", "Compress-Archive -Path ", "Expand-Archive -Path ",
  "Start-Sleep -Seconds ", "Get-Random -Minimum ", "Get-Random -Maximum ", "New-Guid", "Get-TimeZone", "Set-TimeZone ",
  "Get-Culture", "Get-UICulture", "Get-Host", "$PSVersionTable", "$PROFILE", "Test-Path $PROFILE", "notepad $PROFILE",
  "Start-Transcript -Path ", "where.exe ",
  "$env:COMPUTERNAME", "$env:USERNAME", "$env:USERPROFILE", "$env:TEMP", "$env:SystemRoot",
  "[Environment]::GetEnvironmentVariable(", "[System.IO.Path]::Combine(", "[System.IO.File]::Exists(",
  "[System.IO.Directory]::Exists(", "[System.Math]::Round(", "[System.DateTime]::Now",
  "Get-Module -Name ", "Import-Module -Name ", "Remove-Module ", "Install-Module -Scope CurrentUser ",
  "Update-Module ", "Uninstall-Module ", "Find-Module ", "Get-InstalledModule", "Save-Module ",
  "Get-PackageProvider", "Install-Package ", "Get-PackageSource", "Register-PackageSource ",
  "winget install --id ", "winget upgrade --id ", "choco install -y ",
  "Get-AppxPackage", "Remove-AppxPackage ", "Get-WindowsFeature", "Install-WindowsFeature ",
  "Get-HotFix", "Restart-Computer", "Stop-Computer", "Rename-Computer ",
  "Add-Computer ", "Remove-Computer ", "Test-ComputerSecureChannel", "Get-ADUser ", "Get-ADGroup ",
  "Get-ADComputer ", "New-ADUser ", "Set-ADUser ", "Search-ADAccount ",
];

export type TerminalHintPlatform = "unix" | "windows" | "any";
export type TerminalHintBuiltinSet = {
  id: string;
  name: string;
  platform: TerminalHintPlatform;
  commands: string[];
};

function uniqueCommands(commands: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const command of commands) {
    if (!command.trim() || command.length > 500 || /[\x00-\x1f\x7f]/.test(command) || seen.has(command)) continue;
    seen.add(command);
    out.push(command);
  }
  return out;
}

const AI_CLI_TOOLS = new Set([
  "opencode", "codex", "claude", "codebuddy", "agy", "pi", "cmdc", "gemini", "aider", "cursor", "cursor-agent", "copilot",
]);
const FRONTEND_TOOLS = new Set([
  "npm", "npx", "pnpm", "yarn", "bun", "bunx", "node", "deno", "vite", "next", "nuxt", "tsc", "eslint", "prettier",
  "vitest", "jest", "playwright", "webpack", "rollup", "esbuild", "turbo", "nx", "biome", "tailwindcss",
]);
const BACKEND_TOOLS = new Set([
  "python", "python3", "pip", "pip3", "pipx", "poetry", "uv", "conda", "cargo", "rustup", "rustc", "go", "gofmt",
  "javac", "java", "mvn", "gradle", "gradlew", "./gradlew", "dotnet", "gcc", "g++", "clang", "make", "cmake", "ninja",
  "bazel", "meson", "php", "composer", "phpunit", "ruby", "gem", "bundle", "bundler", "rails", "rake", "lua", "perl",
  "Rscript", "swift", "kotlinc", "scala",
]);
const DATABASE_TOOLS = new Set([
  "mysql", "mysqldump", "psql", "pg_dump", "pg_restore", "sqlite3", "redis-cli", "mongosh", "mongo", "clickhouse-client", "duckdb",
]);
const NETWORK_TOOLS = new Set([
  "ping", "ping6", "curl", "wget", "aria2c", "axel", "ss", "netstat", "ip", "ifconfig", "dig", "nslookup", "host",
  "traceroute", "mtr", "fping", "hping3", "nping", "nc", "telnet", "openssl", "arp", "route", "iptables", "ufw",
  "tcpdump", "nmap", "ssh", "scp", "sftp", "rsync", "mosh", "ftp", "ssh-keygen", "ssh-copy-id", "certbot", "whois",
  "nmcli", "iwconfig", "iw", "ethtool", "mii-tool", "socat", "iftop", "nethogs", "bmon",
]);
const GIT_TOOLS = new Set(["git", "gh", "glab"]);
const DOCKER_TOOLS = new Set([
  "docker", "docker-compose", "kubectl", "helm", "k9s", "kubectx", "kubens", "minikube", "kind", "terraform",
  "ansible", "ansible-playbook", "ansible-vault", "vagrant",
]);

function commandHead(command: string) {
  return command.trimStart().split(/\s+/)[0] || "";
}

function unixCollection(command: string) {
  const head = commandHead(command);
  if (AI_CLI_TOOLS.has(head)) return "ai-cli";
  if (FRONTEND_TOOLS.has(head)) return "frontend";
  if (BACKEND_TOOLS.has(head)) return "backend";
  if (DATABASE_TOOLS.has(head)) return "database";
  if (NETWORK_TOOLS.has(head)) return "network";
  if (GIT_TOOLS.has(head)) return "git";
  if (DOCKER_TOOLS.has(head)) return "docker-k8s";
  return "system";
}

const UNIX_EXISTING = [...UNIX_DICT, ...UNIX_DICT_EXTRA];
const UNIX_BY_COLLECTION = (id: string) => UNIX_EXISTING.filter((command) => unixCollection(command) === id);

const SYSTEM_HINTS = [
  "systemd-run ", "systemd-run --user ", "loginctl list-sessions", "journalctl --since '10 minutes ago'",
  "lsns", "nsenter ", "unshare ", "chroot ", "capsh --print", "getcap ", "setcap ",
];
const GIT_HINTS = [
  "git switch -c ", "git restore ", "git restore --staged ", "git clean -fd", "git clean -n",
  "git fetch --prune", "git pull --ff-only", "git push -u origin ", "git log --graph --oneline --all",
  "git diff HEAD~1", "git diff --name-only", "git ls-files", "git check-ignore -v ",
];
const DOCKER_HINTS = [
  "docker compose up -d --wait", "docker compose up --pull always -d", "docker compose config --quiet",
  "docker context ls", "docker buildx inspect", "docker scout cves ",
  "kubectl apply -f -", "kubectl rollout status deployment/", "kubectl get pods --field-selector=status.phase!=Running",
  "kubectl describe events", "kubectl get events -A --sort-by=.metadata.creationTimestamp", "helm lint ",
];
const FRONTEND_HINTS = [
  "vite", "vite build", "vite preview", "npm create vite@latest ", "npm run typecheck", "npm run lint",
  "next dev", "next build", "next start", "next lint", "nuxt dev", "nuxt build", "nuxt generate", "nuxt preview",
  "tsc --noEmit", "tsc --watch", "eslint .", "eslint --fix .", "prettier --check .", "prettier --write .",
  "vitest", "vitest run", "jest", "playwright test", "bun dev", "bun build", "bun test", "pnpm test",
  "yarn build", "tailwindcss ", "webpack", "rollup -c", "esbuild ", "turbo ", "nx ", "biome check .",
];
const BACKEND_HINTS = [
  "uv init ", "uv sync", "uv add ", "uv run ", "poetry init", "poetry install", "poetry run ", "pipx install ",
  "python -m venv ", "python -m pip install ", "conda create -n ", "go run .", "go build ./...", "go test ./...",
  "go mod download", "cargo watch -x run", "mvn clean package", "mvn -DskipTests package", "gradle bootRun",
  "./gradlew build", "./mvnw clean install", "dotnet new ", "dotnet restore", "dotnet publish", "dotnet watch run",
  "php artisan ", "composer dump-autoload", "phpunit", "bundle exec ", "rails new ", "rails db:migrate", "rails console", "rake ",
];
const AI_CLI_HINTS = [
  "opencode", "opencode run ", "opencode auth login", "opencode models", "opencode --help",
  "codex", "codex exec ", "codex login", "codex --help", "claude", "claude -p ", "claude --model ", "claude --resume ",
  "codebuddy", "codebuddy -p ", "agy", "agy run ", "pi", "pi run ", "cmdc", "cmdc help",
  "gemini", "gemini -p ", "aider", "aider --model ", "cursor", "cursor-agent", "cursor-agent --help", "copilot", "copilot -p ",
];
const DATABASE_HINTS = [
  "mysql --version", "mysql -u root -p", "mysqldump -u root -p ", "psql -U postgres", "psql -c ",
  "pg_dump -U postgres ", "redis-cli -h ", "redis-cli info", "redis-cli keys *", "mongosh mongodb://localhost:27017",
  "sqlite3 app.db", "sqlite3 app.db '.tables'", "sqlite3 app.db '.schema'", "clickhouse-client --query ", "duckdb ",
];
const NETWORK_HINTS = [
  "curl --version", "curl -fsS ", "curl -X POST -H 'Content-Type: application/json' -d ",
  "ping 1.1.1.1", "dig +short example.com", "openssl s_client -servername ", "ip -br addr", "ss -tulpen",
  "lsof -i TCP:80", "nc -l 8080", "nmap -sV ",
];

export const BUILTIN_HINT_SETS: readonly TerminalHintBuiltinSet[] = [
  {
    id: "system", name: "系统与运维", platform: "unix",
    commands: uniqueCommands([...UNIX_BY_COLLECTION("system"), ...SYSTEM_HINTS]),
  },
  {
    id: "windows", name: "Windows 命令", platform: "windows",
    commands: uniqueCommands([...WINDOWS_CMD_DICT, ...WINDOWS_CMD_DICT_EXTRA, ...POWERSHELL_DICT, ...POWERSHELL_DICT_EXTRA]),
  },
  {
    id: "git", name: "Git", platform: "any",
    commands: uniqueCommands([...UNIX_BY_COLLECTION("git"), ...GIT_HINTS]),
  },
  {
    id: "docker-k8s", name: "Docker 与 K8s", platform: "any",
    commands: uniqueCommands([...UNIX_BY_COLLECTION("docker-k8s"), ...DOCKER_HINTS]),
  },
  {
    id: "frontend", name: "前端工具链", platform: "any",
    commands: uniqueCommands([...UNIX_BY_COLLECTION("frontend"), ...FRONTEND_HINTS]),
  },
  {
    id: "backend", name: "后端工具链", platform: "unix",
    commands: uniqueCommands([...UNIX_BY_COLLECTION("backend"), ...BACKEND_HINTS]),
  },
  {
    id: "database", name: "数据库", platform: "any",
    commands: uniqueCommands([...UNIX_BY_COLLECTION("database"), ...DATABASE_HINTS]),
  },
  {
    id: "network", name: "网络工具", platform: "unix",
    commands: uniqueCommands([...UNIX_BY_COLLECTION("network"), ...NETWORK_HINTS]),
  },
];

export const AI_CLI_COMMANDS = uniqueCommands([...UNIX_BY_COLLECTION("ai-cli"), ...AI_CLI_HINTS]);

export const BUILTIN_HINT_SET_IDS = BUILTIN_HINT_SETS.map((set) => set.id);

export function builtinCommandsForPlatform(platform: "windows" | "unix") {
  const commands: string[] = [];
  for (const set of BUILTIN_HINT_SETS) {
    if (set.platform === "any" || set.platform === platform) commands.push(...set.commands);
  }
  return uniqueCommands(commands);
}

export function termDict(platform: "windows" | "unix"): readonly string[] {
  return builtinCommandsForPlatform(platform);
}
