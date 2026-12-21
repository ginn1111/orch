#!/bin/sh
# Herdr and gorch-shape link into this checkout, so it must survive installation.
set -eu

fail() {
    echo "gorch: $1" >&2
    exit "$2"
}

main() {
    repo=https://github.com/ginn1111/orch.git
    dir=${XDG_DATA_HOME:-"$HOME/.local/share"}/orch
    unset GINFLOW_GITHUB_TOKEN GH_TOKEN GITHUB_TOKEN
    for tool in git node; do
        command -v "$tool" >/dev/null || fail "$tool is required but not on PATH" 2
    done

    if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
        git clone --depth 1 --branch main "$repo" "$dir" || fail "could not clone $repo" 1
    else
        [ ! -L "$dir" ] && [ -d "$dir/.git" ] &&
            [ "$(git -C "$dir" config --local --get remote.origin.url)" = "$repo" ] &&
            [ "$(git -C "$dir" symbolic-ref --short HEAD)" = main ] ||
            fail "$dir is not the expected orch checkout on main; leaving it alone" 1
        changes=$(git -C "$dir" status --porcelain) || fail "could not inspect $dir" 1
        [ -z "$changes" ] || fail "$dir has local changes; leaving it alone" 1
        git -C "$dir" fetch origin main || fail "could not fetch $repo" 1
        git -C "$dir" merge-base --is-ancestor HEAD FETCH_HEAD ||
            fail "cannot fast-forward $dir; leaving local commits alone" 1
        git -C "$dir" merge --ff-only FETCH_HEAD || fail "could not update $dir" 1
    fi

    cd "$dir"
    exec node gorch/bin/install.js plugin "$@"
}

# With curl | sh, wait for the whole function before doing any work.
main "$@"
