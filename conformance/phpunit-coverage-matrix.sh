#!/bin/sh
# phpunit coverage matrix (PHPUnit 9.6/10.5/11.5 x pcov/xdebug/phpdbg; clover, cobertura, crap4j, xml dir vs plain phpunit).
# Run inside a box with php8.3 + pcov + xdebug (+ phpdbg) and /root/{matest,gen-php.py,composer.phar}; verified 2026-12-10: 6/6 combos identical;
# phpdbg could not be verified (PHPUnit 9.6/10.5 itself crashes under phpdbg 8.3.6).
# matest phpunit coverage matrix: plain phpunit vs matest, every report format, per PHPUnit version x driver.
# runs in a box with php8.3 + pcov + xdebug + phpdbg and /root/{matest,gen-php.py,composer.phar}
cd /root
printf '#!/bin/sh\nexec php -d xdebug.mode=off "$@"\n' > php-pcov
printf '#!/bin/sh\nXDEBUG_MODE=coverage exec php -d pcov.enabled=0 "$@"\n' > php-xdebug
printf '#!/bin/sh\nexec phpdbg -qrr "$@"\n' > php-phpdbg
chmod +x php-pcov php-xdebug php-phpdbg
cat > cmp.py <<'EOF'
import re, sys, os
def norm(s): return re.sub(r'<timestamp>[^<]*</timestamp>|(generated|timestamp|time)="[^"]*"', '', s)
def rd(p): return norm(open(p, errors='replace').read())
o, m, res = sys.argv[1], sys.argv[2], []
for name in ('clover.xml', 'cob.xml', 'crap.xml'):
    try: res.append('%s=%s' % (name.split('.')[0], 'OK' if rd(o + '/' + name) == rd(m + '/' + name) else 'DIFF'))
    except Exception as e: res.append('%s=MISSING(%s)' % (name.split('.')[0], 'o' if not os.path.exists(o + '/' + name) else 'm'))
def tree(d):
    out = {}
    for r, _, fs in os.walk(d):
        for f in fs: out[os.path.relpath(os.path.join(r, f), d)] = rd(os.path.join(r, f))
    return out
try:
    a, b = tree(o + '/xml'), tree(m + '/xml')
    bad = [k for k in sorted(set(a) | set(b)) if a.get(k) != b.get(k)]
    res.append('xml=%s' % ('OK(%d files)' % len(a) if not bad and a else 'DIFF ' + ','.join(bad[:3])))
except Exception as e: res.append('xml=ERR')
print(' '.join(res))
EOF
for combo in 9.6:pcov 9.6:xdebug 10.5:pcov 10.5:xdebug 11.5:pcov 11.5:xdebug; do
  v=${combo%%:*}; d=${combo##*:}; dir=/root/cv$v; W=/root/php-$d
  if [ ! -d $dir ]; then python3 gen-php.py $dir 60 $v >/dev/null; (cd $dir && php /root/composer.phar install -q --no-interaction --no-progress --prefer-dist 2>&1 | tail -2); fi
  cd $dir; rm -r o m 2>/dev/null; mkdir o m
  $W vendor/bin/phpunit --coverage-clover o/clover.xml --coverage-xml o/xml --coverage-cobertura o/cob.xml --coverage-crap4j o/crap.xml > o/out.txt 2>&1; pe=$?
  PHP=$W MATEST_SCRATCH=/root/ms /root/matest phpunit --jobs 4 --coverage-clover m/clover.xml --coverage-xml m/xml --coverage-cobertura m/cob.xml --coverage-crap4j m/crap.xml > m/m.json 2> m/err; me=$?
  echo "$v $d: phpunit exit $pe, matest exit $me | $(grep -E '^OK|Tests:' o/out.txt | head -1 | cut -c1-60) | $(tail -1 m/err | cut -c1-70)"
  echo "   $(python3 /root/cmp.py o m)"
  [ $me -ne 0 ] && tail -3 m/err | cut -c1-160
  cd /root
done
