#!/bin/sh
# The gorch command, Herdr and gorch-shape all link into this checkout.
set -eu

fail() {
    echo "gorch: $1" >&2
    exit "$2"
}

checkout() {
    repo=https://github.com/ginn1111/orch.git
    dir=${XDG_DATA_HOME:-"$HOME/.local/share"}/orch
    command -v git >/dev/null || fail "install Git first: https://git-scm.com/downloads" 2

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
}

main() {
    unset GINFLOW_GITHUB_TOKEN GH_TOKEN GITHUB_TOKEN
    if [ "${1-}" = --local ]; then
        shift  # npm run setup uses the current checkout
    else
        checkout
    fi

    # Install the shell command before checking anything that `gorch doctor` can diagnose.
    cli=$PWD/gorch/bin/gorch
    [ -x "$cli" ] || fail "no gorch executable at $cli" 1
    bin=$HOME/.local/bin
    mkdir -p "$bin"
    if [ ! -e "$bin/gorch" ] && [ ! -L "$bin/gorch" ]; then
        ln -s "$cli" "$bin/gorch"
    fi
    if [ ! -L "$bin/gorch" ] || [ "$(readlink "$bin/gorch")" != "$cli" ]; then
        echo "gorch: $bin/gorch already exists; left alone. Use $cli doctor." >&2
    else
        echo "CLI: $bin/gorch"
        if [ "$(command -v gorch || :)" != "$bin/gorch" ]; then
            echo 'To use gorch in your shell, run: export PATH="$HOME/.local/bin:$PATH"'
        fi
        echo 'Check prerequisites with: gorch doctor'
    fi
    exec "$cli" plugin "$@"
}

# With curl | sh, wait for the whole function before doing any work.
main "$@"
