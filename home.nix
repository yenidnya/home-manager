{
  config,
  inputs,
  lib,
  pkgs,
  username,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) isDarwin isLinux;
  configRepository = "${config.xdg.configHome}/home-manager";
  unstable = inputs.nixpkgs-unstable.legacyPackages.${pkgs.stdenv.hostPlatform.system};
  logcat-colorize = pkgs.callPackage ./packages/logcat-colorize.nix { };

  # The nixpkgs wrapper prepends Nix libraries to LD_LIBRARY_PATH; the library-path plugin restores the value it saw.
  opencode =
    if isLinux then
      pkgs.symlinkJoin {
        inherit (unstable.opencode) name meta;
        paths = [ unstable.opencode ];
        nativeBuildInputs = [ pkgs.makeWrapper ];
        postBuild = ''
          rm $out/bin/opencode
          makeWrapper ${unstable.opencode}/bin/opencode $out/bin/opencode \
            --run 'export OPENCODE_INHERITED_LD_LIBRARY_PATH="''${LD_LIBRARY_PATH-}"'
        '';
      }
    else
      unstable.opencode;

  # Keyed by Mason package name: Neovim labels these as Nix-managed and Mason refuses to install them.
  neovimTools = {
    eslint_d = pkgs.eslint_d;
    json-lsp = pkgs.vscode-langservers-extracted;
    lua-language-server = pkgs.lua-language-server;
    mdformat = pkgs.mdformat;
    prettierd = pkgs.prettierd;
    # Unwrapped, so it reads std sources from the rustup toolchain instead of nixpkgs' Rust.
    # rustup also ships a rust-analyzer proxy, which fails without the toolchain component.
    rust-analyzer = lib.hiPrio unstable.rust-analyzer-unwrapped;
    shfmt = pkgs.shfmt;
    stylua = pkgs.stylua;
    taplo = pkgs.taplo;
    typescript-language-server = pkgs.typescript-language-server;
    typos-lsp = pkgs.typos-lsp;
    zls = pkgs.zls;
  };
in
{
  home = {
    inherit username;
    homeDirectory = if isDarwin then "/Users/${username}" else "/home/${username}";
    stateVersion = "24.11";

    packages =
      with pkgs;
      [
        age
        bat
        btop
        bun
        cargo-binstall
        cargo-nextest
        cargo-sweep
        ccache
        cmake
        ffmpeg
        gettext
        graphviz
        grcov
        gnupg
        jq
        just
        lazygit
        libjpeg
        logcat-colorize
        luajitPackages.luacheck
        mdbook
        mitmproxy
        ninja
        openssl
        pkg-config
        python3
        ripgrep
        rustup
        tree
        tree-sitter
        uv
        unstable.codebase-memory-mcp
        opencode
        vcpkg
        zig
      ]
      ++ lib.attrValues neovimTools
      ++ lib.optionals isDarwin [
        docker
        nerd-fonts.jetbrains-mono
      ]
      # SSH sessions started from Kitty arrive with TERM=xterm-kitty.
      ++ lib.optionals isLinux [ kitty.terminfo ];

    sessionPath = [
      "$HOME/.nix-profile/bin"
      "$HOME/.local/bin"
      "$HOME/.cargo/bin"
      # Processes started outside an interactive shell, such as MCP servers, never run mise's prompt hook.
      "${config.xdg.dataHome}/mise/shims"
      "${configRepository}/bin"
    ]
    ++ lib.optionals isDarwin [
      "/opt/homebrew/bin"
      "/opt/homebrew/sbin"
    ];

    sessionVariables = {
      CARGO_HOME = "$HOME/.cargo";
      EDITOR = "nvim";
      LUA_CPATH = ";;?${pkgs.stdenv.hostPlatform.extensions.sharedLibrary}";
      LUA_PATH = ";;${config.xdg.configHome}/nvim/lua/yenidnya/?.lua";
      VISUAL = "nvim";
    }
    # Home Manager exports this only to systemd user services; SSH logins need it to find Kitty's terminfo.
    // lib.optionalAttrs isLinux { TERMINFO_DIRS = config.systemd.user.sessionVariables.TERMINFO_DIRS; };

    # Spotlight refuses to index /nix, so store symlinks stay invisible to
    # Alfred. Real APFS aliases are indexable.
    activation.aliasNixApplications = lib.mkIf isDarwin (
      lib.hm.dag.entryAfter
        [
          "writeBoundary"
          "linkGeneration"
        ]
        ''
          aliasDir="$HOME/Applications/Nix Apps"
          run rm -rf "$aliasDir"
          run mkdir -p "$aliasDir"
          for app in "$HOME/Applications/Home Manager Apps"/*.app; do
            [ -e "$app" ] || continue
            run ${pkgs.mkalias}/bin/mkalias \
              "$(${pkgs.coreutils}/bin/readlink -f "$app")" \
              "$aliasDir/$(${pkgs.coreutils}/bin/basename "$app")"
          done
          run /usr/bin/mdimport "$aliasDir"
        ''
    );

  };

  targets.genericLinux = lib.mkIf isLinux {
    enable = true;
    gpu.enable = false;
  };

  xdg = {
    enable = true;

    configFile = {
      ".taplo.toml".source = ./.taplo.toml;
      "btop/btop.conf".source = config.lib.file.mkOutOfStoreSymlink "${configRepository}/btop/btop.conf";
      "git/ignore".source = ./git/ignore;
      "nvim".source = config.lib.file.mkOutOfStoreSymlink "${configRepository}/nvim";
      "opencode".source = config.lib.file.mkOutOfStoreSymlink "${configRepository}/opencode";
      "steering".source = config.lib.file.mkOutOfStoreSymlink "${configRepository}/steering";
      "typos.toml".source = ./typos.toml;
      "zsh/.p10k.zsh".source = ./zsh/p10k.zsh;
    };
  };

  programs = {
    fzf = {
      enable = true;
      enableZshIntegration = true;
    };

    git = {
      enable = true;
      lfs.enable = true;
      settings = {
        user = {
          name = "Batuhan Yenidunya";
          email = "batuhanyndny@gmail.com";
        };
        pull.rebase = true;
        core.excludesFile = "${config.xdg.configHome}/git/ignore";
      };
      includes = [
        {
          condition = "gitdir:${config.xdg.configHome}/home-manager/";
          contents.user.email = "batuhanyndny@gmail.com";
        }
      ];
    };

    home-manager.enable = true;

    kitty = {
      enable = isDarwin;
      # Every window runs tmux, which keeps the shell's prompt marks from reaching Kitty.
      shellIntegration.mode = "disabled";
      settings = {
        font_family = ''family="JetBrainsMono Nerd Font Mono" style=Light'';
        bold_font = ''family="JetBrainsMono Nerd Font Mono" style=Bold'';
        italic_font = ''family="JetBrainsMono Nerd Font Mono" style=Italic'';
        bold_italic_font = ''family="JetBrainsMono Nerd Font Mono" style="Bold Italic"'';
        font_size = 18;
        # Kitty rounds the glyph advance up to whole pixels, Alacritty rounds it down.
        modify_font = "cell_width -1px";
        # The macOS default adds 30% contrast, which thickens light text on a dark background.
        text_composition_strategy = "1.0 0";
        # The Mono font shrinks icons to one cell; this font's wider icons use the next cell when it is a space.
        symbol_map = "U+E000-U+E00A,U+E0A0-U+E0A3,U+E0B0-U+E0C8,U+E0CA,U+E0CC-U+E0D2,U+E0D4,U+E0D6-U+E0D7,U+E200-U+E2A9,U+E300-U+E3E3,U+E5FA-U+E6B8,U+E700-U+E8EF,U+EA60-U+EA88,U+EA8A-U+EA8C,U+EA8F-U+EAC7,U+EAC9,U+EACC-U+EB09,U+EB0B-U+EB4E,U+EB50-U+EC1E,U+ED00-U+EFCE,U+F000-U+F381,U+F400-U+F533,U+F0001-U+F1AF0 JetBrainsMono Nerd Font";

        foreground = "#d8d8d8";
        background = "#181818";
        background_opacity = "0.99";
        cursor = "#d8d8d8";
        cursor_text_color = "#181818";
        selection_foreground = "none";
        selection_background = "none";
        color0 = "#181818";
        color1 = "#ab4642";
        color2 = "#a1b56c";
        color3 = "#f7ca88";
        color4 = "#7cafc2";
        color5 = "#ba8baf";
        color6 = "#86c1b9";
        color7 = "#d8d8d8";
        color8 = "#585858";
        color9 = "#ab4642";
        color10 = "#a1b56c";
        color11 = "#f7ca88";
        color12 = "#7cafc2";
        color13 = "#ba8baf";
        color14 = "#86c1b9";
        color15 = "#f8f8f8";
        color16 = "#dc9656";
        color17 = "#a16946";
        color18 = "#282828";
        color19 = "#383838";
        color20 = "#b8b8b8";
        color21 = "#e8e8e8";

        cursor_blink_interval = 0;
        scrollback_lines = 100000;
        wheel_scroll_multiplier = 3;
        copy_on_select = "clipboard";

        enable_audio_bell = false;
        visual_bell_duration = "0.2";
        visual_bell_color = "#ffffff";

        remember_window_size = false;
        initial_window_width = "125c";
        initial_window_height = "28c";
        window_padding_width = 5;
        # tmux keeps the sessions of a closed window.
        confirm_os_window_close = 0;
        macos_quit_when_last_window_closed = true;
        # Nix installs and updates Kitty.
        update_check_interval = 0;
      };
    };

    mise = {
      enable = true;
      enableZshIntegration = true;
      globalConfig = lib.mkMerge [
        { tools.node = "20.19.2"; }
        # Official Linux Node builds need glibc 2.28; glibc-217 builds also run on older distributions.
        (lib.mkIf isLinux {
          settings.node = {
            mirror_url = "https://unofficial-builds.nodejs.org/download/release/";
            flavor = "glibc-217";
          };
        })
      ];
    };

    neovim = {
      enable = true;
      defaultEditor = true;
      withRuby = false;
      withPython3 = false;
      sideloadInitLua = true;
      initLua = "vim.g.nix_mason_packages = ${lib.generators.toLua { } (lib.attrNames neovimTools)}";
      # image.nvim converts and scales images with the ImageMagick CLI.
      extraPackages = [ pkgs.imagemagick ];
    };

    tmux = {
      enable = true;
      aggressiveResize = true;
      baseIndex = 1;
      clock24 = true;
      escapeTime = 0;
      focusEvents = true;
      historyLimit = 10000;
      keyMode = "vi";
      mouse = true;
      prefix = "C-a";
      # Remote sessions must survive logout; logind deletes /run/user/<uid> at the last logout.
      secureSocket = false;
      shell = "${pkgs.zsh}/bin/zsh";
      terminal = "tmux-256color";

      plugins = with pkgs.tmuxPlugins; [
        sensible
        vim-tmux-navigator
        {
          plugin = resurrect;
          extraConfig = ''
            set -g @resurrect-save 'S'
            set -g @resurrect-restore 'R'
          '';
        }
      ];

      extraConfig = ''
        set -g default-command "$SHELL"
        set -g allow-rename on
        set -g renumber-windows on
        # image.nvim sends Kitty graphics through tmux to the terminal.
        set -g allow-passthrough on
        set -g detach-on-destroy off
        # Forward OSC 52 copies from programs in panes, such as Neovim over SSH, to the terminal.
        set -s set-clipboard on
        setw -g monitor-activity on
        set -g bell-action any
        set -g visual-bell off
        set -g visual-activity off

        set-option -g status-left-length 100
        set-option -g status-right-length 500
        set-option -g status-right "${lib.optionalString isDarwin "#(tmux-spotify) < "}%H:%M #(date '+%%d/%%m/%%Y')"
        set-option -g status-left "yenidnya > "
        set-option -g status-style "fg=#7C7D83 bg=default"
        set-option -g window-status-format "#{window_index}:#{window_name}#{window_flags} "
        set-option -g window-status-current-format "#{window_index}:#{window_name}#{window_flags} "
        set-option -g window-status-current-style "fg=#dcc7a0"
        set-option -g window-status-activity-style none
        set-option -g status-interval 5

        unbind r
        bind r source-file ~/.config/tmux/tmux.conf\; display-message 'tmux.conf reloaded'
        bind C-p previous-window
        bind C-n next-window
        bind h select-pane -L
        bind j select-pane -D
        bind k select-pane -U
        bind l select-pane -R
        bind -r C-h swap-window -d -t -1
        bind -r C-l swap-window -d -t +1
        bind -r n next-window
        bind -r p previous-window
        bind -r s command-prompt -p "swap this with" "swap-window -s '%%'"
        bind Space last-window
        bind b switch-client -l
        bind q kill-session
        bind | split-window -h -c "#{pane_current_path}"
        bind - split-window -v -c "#{pane_current_path}"
        bind c new-window -c "#{pane_current_path}"
        bind y run -b "tmux show-buffer | tmux load-buffer -w -"\; display-message "copied tmux buffer"
      '';
    };

    zoxide = {
      enable = true;
      enableZshIntegration = true;
      options = [ "--cmd cd" ];
    };

    zsh = {
      enable = true;
      defaultKeymap = "viins";
      dotDir = "${config.xdg.configHome}/zsh";
      enableCompletion = true;
      historySubstringSearch = {
        enable = true;
        searchUpKey = [
          "^[[A"
          "$terminfo[kcuu1]"
        ];
        searchDownKey = [
          "^[[B"
          "$terminfo[kcud1]"
        ];
      };
      syntaxHighlighting.enable = true;

      # macOS updates replace /etc/zshrc and drop the hook the Nix installer added there.
      envExtra = ''
        if [[ -r /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]]; then
          source /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh
        fi
      '';

      plugins = [
        {
          name = "powerlevel10k";
          src = pkgs.zsh-powerlevel10k;
          file = "share/zsh-powerlevel10k/powerlevel10k.zsh-theme";
        }
      ];

      oh-my-zsh = {
        enable = true;
        plugins = [ "git" ];
      };

      shellAliases = {
        lg = "lazygit";
        oldvim = "/usr/bin/vim";
        vim = "nvim";
      };

      initContent = ''
        source ${config.xdg.configHome}/zsh/.p10k.zsh
      '';
    };
  };
}
