return {
	"3rd/image.nvim",
	-- The magick_cli processor needs no Lua rock.
	build = false,
	opts = {
		window_overlap_clear_enabled = true,
		tmux_show_only_in_active_window = true,
	},
}
