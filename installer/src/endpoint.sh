# Sourced by authorize.sh. No DNS lookups or requests until the owner
# confirms the exact HTTPS origin on the local console.
enrollment_origin() {
  input=$(printf '%s' "$1" | LC_ALL=C tr 'A-Z' 'a-z')
  case "$input" in
    https://*) host=${input#https://}; host=${host%/}; host=${host%/answer};;
    enroll.*|enroll-test-[0-9]*.*.*) host=$input;;
    *) host=enroll.$input;;
  esac
  # Match the lab convention, including the disposable live trial.
  case "$host" in *[!a-z0-9.-]*) return 1;; enroll.*.*|enroll-test-[0-9]*.*.*) ;; *) return 1;; esac
  [ "${#host}" -le 253 ] &&
    printf '%s\n' "$host" | LC_ALL=C grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$' ||
    return 1
  printf 'https://%s\n' "$host"
}

choose_enrollment() {
  while :; do
    report 'Lab domain or full enrollment HTTPS URL (Enter to cancel)'
    IFS= read -r input <&3 && [ -n "$input" ] || { report Cancelled; return 1; }
    if ! url=$(enrollment_origin "$input"); then
      report 'Invalid address. Use example.com or https://enroll.example.com'
      continue
    fi
    report "$url"
    report 'Compare with the address shown by homelab enrollment status.'
    report 'Type yes to send network card addresses, no to edit, or Enter to cancel'
    IFS= read -r confirm <&3 || confirm=
    case "$confirm" in
      yes) return 0;;
      no) ;;
      *) report Cancelled; return 1;;
    esac
  done
}
