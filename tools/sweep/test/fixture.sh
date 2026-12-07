#!/bin/sh
# fixture.sh DIR -> a fake HOME with stale caches, build output and temp entries
F=$1
mkdir -p "$F"/Library/Caches/foo "$F"/Library/Caches/com.apple.bar "$F"/Library/Caches/fresh "$F"/.npm/_cacache "$F"/Library/Logs \
  "$F"/tmp/apkSelect123 "$F"/tmp/keepme "$F"/agent "$F"/.Trash/olditem "$F"/Documents/oss/proj/gradle/wrapper \
  "$F"/Documents/oss/proj/app/build "$F"/.gradle/caches/7.0 "$F"/.gradle/caches/8.0 "$F"/.gradle/wrapper/dists/gradle-7.0-bin
mk() { dd if=/dev/urandom of="$1" bs=1024 count="$2" 2>/dev/null; }
mk "$F/Library/Caches/foo/blob" 2048; mk "$F/Library/Caches/com.apple.bar/blob" 2048; mk "$F/Library/Caches/fresh/blob" 2048
mk "$F/.npm/_cacache/blob" 2048; mk "$F/Library/Logs/old.log" 2048; mk "$F/tmp/apkSelect123/blob" 2048; mk "$F/tmp/keepme/blob" 2048
mk "$F/.Trash/olditem/blob" 100; mk "$F/Documents/oss/proj/app/build/out.bin" 11000; mk "$F/.gradle/caches/7.0/blob" 2048
mk "$F/.gradle/caches/8.0/blob" 2048; mk "$F/.gradle/wrapper/dists/gradle-7.0-bin/blob" 2048
echo 'distributionUrl=https\://services.gradle.org/distributions/gradle-8.0-bin.zip' > "$F/Documents/oss/proj/gradle/wrapper/gradle-wrapper.properties"
find "$F" -exec touch -h -t 202601010000 {} +
touch "$F/Library/Caches/fresh/blob" "$F/tmp/keepme/blob"
