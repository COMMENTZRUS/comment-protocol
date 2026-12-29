<?php
/**
 * Plugin Name: Comment Protocol
 * Description: Embeds portable, reputation-weighted comments from Comment Protocol on any post or page.
 * Version: 0.1.1
 * Author: COMMENTZRUS
 * License: MIT
 */

if (!defined('ABSPATH')) {
    exit;
}

define('CP_EMBED_BASE', 'https://www.commentprotocol.com');
define('CP_DEFAULT_APP_ID', 'commentprotocol');
define('CP_DEFAULT_THEME', 'light');

function cp_sanitize_base_url($raw) {
    $url = rtrim(trim((string) $raw), '/');
    $parsed = wp_parse_url($url);
    if (
        !$parsed ||
        empty($parsed['scheme']) ||
        strtolower($parsed['scheme']) !== 'https' ||
        empty($parsed['host']) ||
        isset($parsed['user']) ||
        isset($parsed['pass']) ||
        isset($parsed['port']) ||
        isset($parsed['query']) ||
        isset($parsed['fragment'])
    ) {
        return CP_EMBED_BASE;
    }
    $path = isset($parsed['path']) ? trim((string) $parsed['path'], '/') : '';
    if ($path !== '') {
        return CP_EMBED_BASE;
    }
    $host = strtolower((string) $parsed['host']);
    $allowed_hosts = ['commentprotocol.com', 'www.commentprotocol.com'];
    if (!in_array($host, $allowed_hosts, true)) {
        return CP_EMBED_BASE;
    }
    // Canonicalize apex commentprotocol.com -> www.commentprotocol.com so postMessage origin matches.
    return CP_EMBED_BASE;
}

function cp_sanitize_app_id($raw) {
    $clean = trim(sanitize_text_field((string) $raw));
    return $clean !== '' ? $clean : CP_DEFAULT_APP_ID;
}

function cp_sanitize_theme($raw) {
    return strtolower(trim((string) $raw)) === 'dark' ? 'dark' : 'light';
}

function cp_is_non_body_context() {
    if (function_exists('is_feed') && is_feed()) {
        return true;
    }
    if (function_exists('doing_action') && doing_action('wp_head')) {
        return true;
    }
    return false;
}

function cp_should_latch_dedupe() {
    if (cp_is_non_body_context()) {
        return false;
    }
    if (function_exists('did_action')) {
        if (did_action('wp_body_open') > 0 || did_action('loop_start') > 0) {
            return true;
        }
        // If wp_head already ran without wp_body_open/loop_start, avoid latching prematurely.
        if (did_action('wp_head') > 0) {
            return false;
        }
    }
    return true;
}

function cp_get_base_url() {
    $configured = get_option('cp_base_url', CP_EMBED_BASE);
    return cp_sanitize_base_url(apply_filters('comment_protocol_embed_base', $configured));
}

function cp_embed_script_url() {
    return cp_get_base_url() . '/embed.js';
}

function cp_target_url_for_post($post_id = null) {
    if (!$post_id) {
        $post_id = get_the_ID();
    }
    return get_permalink($post_id);
}

function cp_render_embed($atts = []) {
    static $rendered_keys = [];

    if (cp_is_non_body_context()) {
        return '';
    }

    $default_app_id = cp_sanitize_app_id(get_option('comment_protocol_app_id', CP_DEFAULT_APP_ID));
    $default_theme = cp_sanitize_theme(get_option('comment_protocol_theme', CP_DEFAULT_THEME));
    $atts = shortcode_atts([
        'target' => '',
        'app_id' => $default_app_id,
        'theme' => $default_theme,
    ], $atts, 'comment_protocol');

    $target = $atts['target'] ?: cp_target_url_for_post();
    if (!$target) {
        return '<!-- Comment Protocol: no target URL -->';
    }

    $target_raw = esc_url_raw($target, ['http', 'https']);
    $target_esc = esc_url($target_raw, ['http', 'https']);
    $target_parsed = wp_parse_url($target_raw);
    if (
        !$target_esc ||
        !$target_raw ||
        !$target_parsed ||
        empty($target_parsed['scheme']) ||
        !in_array(strtolower($target_parsed['scheme']), ['http', 'https'], true) ||
        empty($target_parsed['host'])
    ) {
        return '<!-- Comment Protocol: invalid target URL -->';
    }

    $app_id = cp_sanitize_app_id($atts['app_id']);
    $theme = cp_sanitize_theme($atts['theme']);
    $base = cp_get_base_url();
    $script_url = cp_embed_script_url();

    // Guard against duplicate renders for the same target/app on a single page request
    // (e.g., page builders running the_content twice or combining shortcode + auto-embed).
    $normalized_target = rtrim(strtolower($target_raw), '/');
    $dedupe_key = $normalized_target . '|' . $app_id;
    $should_latch = cp_should_latch_dedupe();
    if ($should_latch && isset($rendered_keys[$dedupe_key])) {
        return '';
    }
    if ($should_latch) {
        $rendered_keys[$dedupe_key] = true;
    }

    // Emit a single declarative script tag inside the container (never enqueue a
    // second loader script in the footer, which would execute embed.js twice and
    // inject a duplicate iframe).
    // NOTE: $target_esc is already attribute-escaped by esc_url(); do NOT wrap in esc_attr().
    return sprintf(
        '<div class="comment-protocol-embed" data-cp-target="%1$s" data-cp-app="%2$s" data-cp-base="%3$s" data-cp-theme="%4$s">' .
        '<script src="%5$s" data-target="%1$s" data-app-id="%2$s" data-base="%3$s" data-theme="%4$s" async></script>' .
        '</div>',
        $target_esc,
        esc_attr($app_id),
        esc_attr($base),
        esc_attr($theme),
        esc_url($script_url, ['https'])
    );
}

add_shortcode('comment_protocol', 'cp_render_embed');

function cp_append_embed_to_content($content) {
    static $auto_embedded_posts = [];

    if (
        !is_singular() ||
        !in_the_loop() ||
        !is_main_query() ||
        cp_is_non_body_context()
    ) {
        return $content;
    }
    if (!get_option('comment_protocol_auto_embed', false)) {
        return $content;
    }
    // Skip auto-append if the post already embeds Comment Protocol manually via shortcode.
    if (function_exists('has_shortcode') && has_shortcode($content, 'comment_protocol')) {
        return $content;
    }
    $post_id = (int) get_the_ID();
    $should_latch = cp_should_latch_dedupe();
    if ($post_id > 0 && $should_latch) {
        if (isset($auto_embedded_posts[$post_id])) {
            return $content;
        }
        $auto_embedded_posts[$post_id] = true;
    }
    return $content . cp_render_embed();
}

add_filter('the_content', 'cp_append_embed_to_content');

function cp_settings_page() {
    add_options_page(
        'Comment Protocol',
        'Comment Protocol',
        'manage_options',
        'comment-protocol',
        'cp_settings_render'
    );
}

add_action('admin_menu', 'cp_settings_page');

function cp_settings_render() {
    if (!current_user_can('manage_options')) {
        wp_die('Unauthorized');
    }
    if (isset($_POST['cp_save']) && check_admin_referer('cp_settings')) {
        update_option('comment_protocol_auto_embed', !empty($_POST['auto_embed']));
        update_option('comment_protocol_app_id', cp_sanitize_app_id(wp_unslash($_POST['app_id'] ?? CP_DEFAULT_APP_ID)));
        update_option('comment_protocol_theme', cp_sanitize_theme(wp_unslash($_POST['theme'] ?? CP_DEFAULT_THEME)));
        if (isset($_POST['cp_base_url'])) {
            update_option('cp_base_url', cp_sanitize_base_url(wp_unslash($_POST['cp_base_url'])));
        }
        echo '<div class="updated"><p>Settings saved.</p></div>';
    }
    $auto = get_option('comment_protocol_auto_embed', false);
    $app_id = cp_sanitize_app_id(get_option('comment_protocol_app_id', CP_DEFAULT_APP_ID));
    $theme = cp_sanitize_theme(get_option('comment_protocol_theme', CP_DEFAULT_THEME));
    $base_url = cp_get_base_url();
    ?>
    <div class="wrap">
      <h1>Comment Protocol</h1>
      <p>Replace Disqus-style comments with portable Comment Protocol threads.</p>
      <form method="post">
        <?php wp_nonce_field('cp_settings'); ?>
        <table class="form-table">
          <tr>
            <th>App ID</th>
            <td><input name="app_id" value="<?php echo esc_attr($app_id); ?>" class="regular-text" /></td>
          </tr>
          <tr>
            <th>Base URL (HTTPS)</th>
            <td><input name="cp_base_url" type="url" value="<?php echo esc_attr($base_url); ?>" class="regular-text" /></td>
          </tr>
          <tr>
            <th>Theme</th>
            <td>
              <select name="theme">
                <option value="light" <?php selected($theme, 'light'); ?>>Light</option>
                <option value="dark" <?php selected($theme, 'dark'); ?>>Dark</option>
              </select>
            </td>
          </tr>
          <tr>
            <th>Auto-embed on posts</th>
            <td><label><input type="checkbox" name="auto_embed" <?php checked($auto); ?> /> Append embed to single posts/pages</label></td>
          </tr>
        </table>
        <p>Shortcode: <code>[comment_protocol]</code> or <code>[comment_protocol target="https://yoursite.com/post" theme="dark"]</code></p>
        <?php submit_button('Save', 'primary', 'cp_save'); ?>
      </form>
    </div>
    <?php
}
