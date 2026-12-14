<?php
/**
 * Plugin Name: Comment Protocol
 * Description: Embeds portable, reputation-weighted comments from Comment Protocol on any post or page.
 * Version: 0.1.0
 * Author: COMMENTZRUS
 * License: MIT
 */

if (!defined('ABSPATH')) {
    exit;
}

define('CP_EMBED_BASE', 'https://commentprotocol.com');
define('CP_DEFAULT_APP_ID', 'commentprotocol');

function cp_sanitize_base_url($raw) {
    $url = rtrim(trim((string) $raw), '/');
    $parsed = wp_parse_url($url);
    if (
        !$parsed ||
        empty($parsed['scheme']) ||
        strtolower($parsed['scheme']) !== 'https' ||
        empty($parsed['host'])
    ) {
        return CP_EMBED_BASE;
    }
    $clean = esc_url_raw($url, ['https']);
    return $clean ? rtrim($clean, '/') : CP_EMBED_BASE;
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
    $default_app_id = get_option('comment_protocol_app_id', CP_DEFAULT_APP_ID);
    $atts = shortcode_atts([
        'target' => '',
        'app_id' => $default_app_id,
    ], $atts, 'comment_protocol');

    $target = $atts['target'] ?: cp_target_url_for_post();
    if (!$target) {
        return '<!-- Comment Protocol: no target URL -->';
    }

    $target_esc = esc_url($target, ['http', 'https']);
    $target_raw = esc_url_raw($target, ['http', 'https']);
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

    $app_id = sanitize_text_field($atts['app_id']);
    $base = cp_get_base_url();
    $script_url = cp_embed_script_url();

    wp_enqueue_script(
        'comment-protocol-embed',
        $script_url,
        [],
        '0.1.0',
        true
    );

    $json_flags = JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT;
    $js_src = wp_json_encode($script_url, $json_flags);
    $js_target = wp_json_encode($target_raw, $json_flags);
    $js_app_id = wp_json_encode($app_id, $json_flags);
    $js_base = wp_json_encode($base, $json_flags);

    return sprintf(
        '<div class="comment-protocol-embed" data-cp-target="%1$s" data-cp-app="%2$s" data-cp-base="%3$s"></div>' .
        '<script>(function(){var s=document.createElement("script");s.src=%4$s;s.setAttribute("data-target",%5$s);s.setAttribute("data-app-id",%6$s);s.setAttribute("data-base",%7$s);s.async=true;var m=document.currentScript;if(m&&m.parentNode)m.parentNode.insertBefore(s,m);else document.body.appendChild(s);})();</script>',
        esc_attr($target_esc),
        esc_attr($app_id),
        esc_attr($base),
        $js_src,
        $js_target,
        $js_app_id,
        $js_base
    );
}

add_shortcode('comment_protocol', 'cp_render_embed');

function cp_append_embed_to_content($content) {
    if (!is_singular() || !is_main_query()) {
        return $content;
    }
    if (!get_option('comment_protocol_auto_embed', false)) {
        return $content;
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
        update_option('comment_protocol_app_id', sanitize_text_field(wp_unslash($_POST['app_id'] ?? CP_DEFAULT_APP_ID)));
        if (isset($_POST['cp_base_url'])) {
            update_option('cp_base_url', cp_sanitize_base_url(wp_unslash($_POST['cp_base_url'])));
        }
        echo '<div class="updated"><p>Settings saved.</p></div>';
    }
    $auto = get_option('comment_protocol_auto_embed', false);
    $app_id = get_option('comment_protocol_app_id', CP_DEFAULT_APP_ID);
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
            <th>Auto-embed on posts</th>
            <td><label><input type="checkbox" name="auto_embed" <?php checked($auto); ?> /> Append embed to single posts/pages</label></td>
          </tr>
        </table>
        <p>Shortcode: <code>[comment_protocol]</code> or <code>[comment_protocol target="https://yoursite.com/post"]</code></p>
        <?php submit_button('Save', 'primary', 'cp_save'); ?>
      </form>
    </div>
    <?php
}
